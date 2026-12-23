import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {OnchainWallet,SingleKey,Transaction,type OnchainProvider} from "@arkade-os/sdk";
import {generateSecretKey} from "nostr-tools/pure";
import {settledArkIssue,sweepSpendIssue,bitcoinRecoveryProvider,executeSavedExit,prepareFeeSponsorship,feeChild,savedBitcoinOutput} from "./bitcoin-recovery";
import {validateBitcoinRecords} from "./bitcoin-journal";
import {arkOnly} from "./ark";
import {hex} from "../protocol";
import {prepareEscrowExit} from "./escrow-exit";
import {readExitPackage,type ExitMaterial} from "./exit";
import {escrowExitFixture} from "../../test/escrow-exit-fixture";
import {offchainFixture} from "../../test/offchain-fixture";
import {ownedExit} from "../../test/owned-exit-fixture";
import {relayFixture} from "../../test/relay-fixture";
import {recoveryDigest,RecoveryReplicas,type RecoveryHead,decodeRecovery} from "./recovery";
import {localRecovery,saveRecovery,queueRecovery} from "./recovery-store";
await import(new URL("../../public/wasm_exec.js",import.meta.url).href);
const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
const go=new runtime.Go();void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);
const tx=(raw:string)=>Transaction.fromRaw(Uint8Array.from(Buffer.from(raw,"hex")));

async function fixture(escrow=true,unpublished:boolean|"missing"=false,anchorRoot=false,rootVersion=3){
 const owner=SingleKey.fromRandomBytes(),a=await relayFixture(),b=await relayFixture();
 const status=new Set<string>(),raws=new Map<string,Transaction>(),spent=new Map<string,string>(),broadcasts:string[][]=[];
 const unconfirmed=new Set<string>();
 let chainTime=1_000_000,lose=false,blocked=false;
 const provider:OnchainProvider={...arkOnly,
  async getChainTip(){return {height:1000,time:chainTime,hash:"aa".repeat(32)};},
  async getFeeRate(){return 1;},
  async getTxStatus(id){if(blocked)throw new Error("provider unavailable");if(!status.has(id))throw Object.assign(new Error("not found"),{status:404});return {confirmed:!unconfirmed.has(id),blockHeight:100,blockTime:1};},
  async getRawTransaction(id){if(blocked||!raws.has(id))throw new Error("provider unavailable");return Uint8Array.from(Buffer.from(raws.get(id)!.hex,"hex"));},
  async getTxOutspends(id){if(blocked||!status.has(id))throw new Error("provider unavailable");return Array.from({length:raws.get(id)!.outputsLength},(_,i)=>({spent:spent.has(`${id}:${i}`),txid:spent.get(`${id}:${i}`)}));},
  async getCoins(){return [...raws.values()].filter(value=>status.has(value.id)).flatMap(value=>Array.from({length:value.outputsLength},(_,vout)=>({value,vout,out:value.getOutput(vout)})))
    .filter(({value,vout,out})=>hex(out.script!)===hex(feeWallet.onchainP2TR.script!)&&!spent.has(`${value.id}:${vout}`)).map(({value,vout,out})=>({txid:value.id,vout,value:Number(out.amount),status:{confirmed:true,block_height:100,block_time:1}}));},
  async broadcastTransaction(...values){
   broadcasts.push(values);
   for(const value of values){const transaction=tx(value);raws.set(transaction.id,transaction);status.add(transaction.id);unconfirmed.delete(transaction.id);
    for(let i=0;i<transaction.inputsLength;i++){const input=transaction.getInput(i),point=`${hex(input.txid!)}:${input.index}`;assert.ok(!spent.has(point)||spent.get(point)===transaction.id);spent.set(point,transaction.id);}}
   if(lose){lose=false;throw new Error("accepted Bitcoin response lost");}return tx(values[0]).id;
  },
 };
 let feeWallet=await OnchainWallet.create(owner,"mutinynet",provider);
 const fund=new Transaction({version:2});fund.addInput({txid:"07".repeat(32),index:0});fund.addOutput({script:feeWallet.onchainP2TR.script!,amount:100000n});raws.set(fund.id,fund);status.add(fund.id);
 const sdk=await offchainFixture(),ordinary=await ownedExit(sdk),f=await escrowExitFixture(owner,{},!!unpublished,anchorRoot,rootVersion);
 const material=escrow?await prepareEscrowExit(f.wallet,f.request,f.reader,feeWallet.address):ordinary.value;
 if(unpublished==="missing")material.roots[f.root.id]=hex(f.root.unsignedTx);
 if(!escrow){feeWallet=await OnchainWallet.create(sdk.identity,"mutinynet",provider);raws.clear();status.clear();}
 for(const [id,raw]of Object.entries(material.roots)){raws.set(id,tx(raw));status.add(id);}
 if(unpublished){status.delete(f.root.id);raws.set(f.rootParent.id,f.rootParent);status.add(f.rootParent.id);}
 const key=generateSecretKey(),account=crypto.randomUUID(),events:unknown[]=[];
 const replicas=new RecoveryReplicas([a.url,b.url],key);
 let signatures=0;const sign=feeWallet.bumpAnchor;feeWallet.bumpAnchor=async function(...args){signatures++;return sign.apply(this,args);};
 const records=new Map<string,RecoveryHead>();
 if(unpublished){
  const saved=await queueRecovery(account,key,`exit:${material.outpoint}`,material),record=decodeRecovery(key,saved.event,saved.parts);
  records.set(record.entity,{event:saved.event,parts:saved.parts,record:{...record,payload:material}});
 }
 const options=(accountOverride=account)=>({account:accountOverride,key,replicas,material,feeWallet,provider,abort:new AbortController(),feeRate:10,maxFee:20000,current:()=>{},authority:async()=>{},records,progress:()=>{}});
 const run=(abort=new AbortController(),authority=async()=>{},maxFee=10000,feeRate=1)=>executeSavedExit({account,key,replicas,material,feeWallet,provider,abort,feeRate,maxFee,current:()=>abort.signal.throwIfAborted(),authority,records,progress:event=>events.push(event)});
 return {a,b,replicas,key,account,owner,material,events,run,options,spent,broadcasts,raws,status,unconfirmed,provider,feeWallet,records,source:f,get signatures(){return signatures;},
  chainTime:(value:number)=>{chainTime=value;},outage:()=>{blocked=true;},lose:()=>{lose=true;},
  async close(){key.fill(0);replicas.close();await a.close();await b.close();}};
}

test("SDK escrow exit checkpoints exact fee children and preserves principal with no coordinator or participant signer",async t=>{
 const f=await fixture();try{
  const start=performance.now(),result=await f.run();assert.equal(result.preserved,true);assert.equal(f.broadcasts.length,2);assert.equal(f.signatures,2);
  assert.ok(f.broadcasts.every(values=>values.every(value=>Array.from({length:tx(value).inputsLength},(_,i)=>{const input=tx(value).getInput(i);return `${hex(input.txid!)}:${input.index}`;}).every(point=>point!==f.material.outpoint))));
  assert.equal(f.raws.get(f.material.outpoint.split(":")[0])!.getOutput(0).amount,150000n);
  assert.equal((await localRecovery(f.account)).filter(record=>record.entity.startsWith("bitcoin:")).length,2);
  t.diagnostic(JSON.stringify({fixture:"independent SDK Bitcoin escrow preservation",ms:+(performance.now()-start).toFixed(2),feeChildren:2,coordinatorRequests:0,principalSweeps:0,liveNetwork:false}));
 }finally{await f.close();}
});
test("replica outage and phrase archive restore retry the exact saved fee child without re-signing",async()=>{
 const f=await fixture();try{
  f.b.rejectWrites=true;await assert.rejects(f.run());assert.equal(f.broadcasts.length,0);assert.equal(f.signatures,1);
  const records=await localRecovery(f.account),id=records[0].event.id,restoredAccount=crypto.randomUUID();
  f.b.rejectWrites=false;const heads=await f.replicas.read();
  assert.equal(heads.size,1);assert.equal([...heads.values()][0].event.id,id);
  validateBitcoinRecords(heads,readExitPackage(f.material).sweepAddress);
  for(const [entity,{event,record,parts}]of heads)await saveRecovery(restoredAccount,{entity,event,parts,digest:recoveryDigest(record.payload),pending:1});
  // A new database/account proves this is replica-only phrase recovery; the
  // original browser's retained child must not make this test pass accidentally.
  await executeSavedExit({account:restoredAccount,key:f.key,replicas:f.replicas,material:f.material,feeWallet:f.feeWallet,provider:f.provider,abort:new AbortController(),feeRate:1,maxFee:10000,current:()=>{},authority:async()=>{},progress:()=>{}});
  await f.run();assert.equal(f.signatures,2);assert.equal((await localRecovery(f.account)).find(r=>r.event.id===id)!.event.id,id);
 }finally{await f.close();}
});
test("lost accepted Bitcoin reply resumes from chain; stale authority and spent inputs never dispatch",async()=>{
 const f=await fixture();try{
  await assert.rejects(f.run(new AbortController(),async()=>{throw new Error("stale writer");}),/stale writer/);assert.equal(f.broadcasts.length,0);
  f.lose();await assert.rejects(f.run(),/response lost/);assert.equal(f.broadcasts.length,1);await f.run();assert.equal(f.broadcasts.length,2);assert.equal(f.signatures,2);
  await f.run();assert.equal(f.broadcasts.length,2);
 }finally{await f.close();}
 const spent=await fixture();try{
  const root=Object.keys(spent.material.roots)[0];spent.spent.set(`${root}:0`,"ff".repeat(32));await assert.rejects(spent.run(),/already spent/);assert.equal(spent.broadcasts.length,0);
 }finally{await spent.close();}
});
test("handover after fee backup prevents broadcast and a reload cannot reset the package fee cap",async()=>{
 const f=await fixture();try{
  let checks=0;
  await assert.rejects(f.run(new AbortController(),async()=>{if(++checks===3)throw new Error("writer handed over");}),/handed over/);
  assert.equal(f.broadcasts.length,0);assert.equal(f.signatures,1);
  await assert.rejects(f.run(new AbortController(),async()=>{},0),/fee budget/);
  assert.equal(f.signatures,1);assert.equal(f.broadcasts.length,0);
  f.lose();await assert.rejects(f.run(),/response lost/);assert.equal(f.broadcasts.length,1);
  await assert.rejects(f.run(new AbortController(),async()=>{},0),/fee budget/);
  assert.equal(f.broadcasts.length,1);assert.equal(f.signatures,1);
  await f.run();assert.equal(f.broadcasts.length,2);assert.equal(f.signatures,2);
 }finally{await f.close();}
});
test("ordinary saved sweep waits for CSV, resumes exact bytes and rejects spent outputs and provider outages",async()=>{
 const f=await fixture(false);try{
  assert.deepEqual(savedBitcoinOutput(f.material,"exit").sweepDelay,{type:"seconds",value:86016});
  f.chainTime(10);const abort=new AbortController();f.events.push=event=>{if((event as {status:string}).status==="waiting_csv")abort.abort();return 1;};
  await assert.rejects(f.run(abort));assert.equal(f.broadcasts.length,0);
  f.chainTime(1_000_000);await f.run();assert.equal(f.broadcasts.length,1);await f.run();assert.equal(f.broadcasts.length,1);
 }finally{await f.close();}
 const f2=await fixture(false);try{f2.outage();await assert.rejects(f2.run(),/unavailable/);assert.equal(f2.broadcasts.length,0);}finally{await f2.close();}
 const f3=await fixture(false);try{f3.chainTime(10);f3.spent.set(f3.material.outpoint,"ff".repeat(32));await assert.rejects(f3.run(),/already spent/);assert.equal(f3.broadcasts.length,0);}finally{await f3.close();}
 const f4=await fixture();try{f4.status.delete(Object.keys(f4.material.roots)[0]);await assert.rejects(f4.run(),/authenticated saved exit package/);assert.equal(f4.broadcasts.length,0);assert.equal(f4.signatures,0);}finally{await f4.close();}
});
test("an exact settled Ark output blocks recovery while an unavailable indexer permits offline exit",async t=>{
 const f=await fixture(false);
 try{
  const material=f.material,[txid,index]=material.outpoint.split(":"),settledBy="ab".repeat(32);
  const reply=t.mock.method(globalThis,"fetch",async()=>Response.json({vtxos:[{outpoint:{txid,vout:Number(index)},script:material.script,amount:String(material.value),isSpent:true,settledBy}]}));
  const sweep=readExitPackage(material).steps.find(step=>step.kind==="sweep")!;
  const check=()=>settledArkIssue(material,sweep.txid,"https://ark.invalid",new AbortController().signal,f.provider);
  assert.equal((await check())?.txid,settledBy);
  reply.mock.mockImplementation(async()=>new Response(null,{status:503}));
  assert.equal(await check(),undefined);
 }finally{await f.close();}
});
test("a spent flag without a transaction ID reconciles only the exact saved sweep",async()=>{
 const f=await fixture(false);
 try{
  const [parent,index]=f.material.outpoint.split(":");
  const read=f.provider.getTxOutspends.bind(f.provider);
  let unknown=false;
  f.provider.getTxOutspends=async id=>(await read(id)).map((spend,i)=>
   id===parent && i===Number(index) && (unknown||spend.spent) ? {spent:true} : spend);
  unknown=true;
  const sweep=readExitPackage(f.material).steps.find(step=>step.kind==="sweep")!;
  assert.match((await sweepSpendIssue(f.material,sweep.txid,f.provider))!.message,/could not identify/);
  await assert.rejects(f.run(),/could not identify/);
  assert.equal(f.broadcasts.length,0);
  unknown=false;
  await f.run();
  await f.run();
  assert.equal(f.broadcasts.length,1);
 }finally{await f.close();}
});
test("incomplete block metadata requires a matching canonical block before deriving the timelock",async()=>{
 const hash="aa".repeat(32),parent="bb".repeat(32);
 let mismatch=false;
 const fetcher=async(url:RequestInfo|URL)=>{
  const path=new URL(String(url)).pathname;
  if(path.endsWith("/status"))return Response.json({confirmed:true,block_height:100,block_hash:hash});
  if(path.endsWith("/block-height/100"))return new Response(mismatch?parent:hash);
  if(path.endsWith("/block-height/99"))return new Response(parent);
  if(path.endsWith("/block/"+parent))return Response.json({height:99,id:parent,mediantime:12345});
  return Response.json({id:hash,height:100});
 };
 const provider=()=>bitcoinRecoveryProvider("https://bitcoin.invalid",new AbortController(),fetcher);
 assert.deepEqual(await provider().getTxStatus("cc".repeat(32)),{confirmed:true,blockTime:12345,blockHeight:100});
 mismatch=true;
 await assert.rejects(provider().getTxStatus("cc".repeat(32)),/inconsistent block/);
});
test("Bitcoin provider distinguishes missing transactions, aborts outages and uses previous-block MTP",async()=>{
 const calls:string[]=[],abort=new AbortController();let unavailable=false;
 const fetcher=(async(url:unknown)=>{const path=new URL(String(url)).pathname;calls.push(path);
  if(unavailable)return new Response("outage",{status:503});
  if(path.includes("00".repeat(32)))return new Response("absent",{status:404});
  if(path.endsWith("/outspends"))return Response.json([{spent:false}]);
  if(path.endsWith("/status"))return Response.json({confirmed:true,block_height:100,block_hash:"aa".repeat(32)});
  if(path.includes("aa".repeat(32)))return Response.json({height:100,timestamp:999999999,previousblockhash:"bb".repeat(32)});
  return Response.json({height:99,mediantime:500});}) as typeof fetch;
 const provider=bitcoinRecoveryProvider("https://bitcoin.invalid",abort,fetcher);
 await assert.rejects(provider.getTxStatus("00".repeat(32)));assert.equal(abort.signal.aborted,false);
 await assert.rejects(provider.getTxOutspends("00".repeat(32)),error=>(error as {status?:number}).status===404);assert.equal(abort.signal.aborted,false);
 assert.deepEqual(await provider.getTxOutspends("01".repeat(32)),[{spent:false}]);
 assert.deepEqual(await provider.getTxStatus("01".repeat(32)),{confirmed:true,blockHeight:100,blockTime:500});
 unavailable=true;await assert.rejects(provider.getTxStatus("02".repeat(32)),/503/);assert.equal(abort.signal.aborted,true);
 const spendsAbort=new AbortController(),spends=bitcoinRecoveryProvider("https://bitcoin.invalid",spendsAbort,fetcher);
 await assert.rejects(spends.getTxOutspends("02".repeat(32)),/503/);assert.equal(spendsAbort.signal.aborted,true);
 const missingBlock=new AbortController(),incomplete=bitcoinRecoveryProvider("https://bitcoin.invalid",missingBlock,(async(url:unknown)=>String(url).endsWith("/status")
  ?Response.json({confirmed:true,block_height:100,block_hash:"aa".repeat(32)}):new Response("missing block metadata",{status:404})) as typeof fetch);
 await assert.rejects(incomplete.getTxStatus("01".repeat(32)),/404/);assert.equal(missingBlock.signal.aborted,true);
});

test("unpublished signed root uses the existing SDK executor and keeps the escrow policy unchanged",async t=>{
 const f=await fixture(true,true);try{
  const original=JSON.stringify(f.material),start=performance.now();await f.run();
  assert.equal(f.broadcasts.length,3);assert.deepEqual(f.broadcasts[0],[f.source.root.hex]);
  assert.equal(f.spent.has(f.material.outpoint),false);assert.equal(JSON.stringify(f.material),original);
  const saved=(await localRecovery(f.account)).filter(saved=>saved.entity.startsWith("exit:"));
  assert.equal(saved.length,1);assert.ok(f.a.writes.includes(saved[0].event.id)&&f.b.writes.includes(saved[0].event.id));
  await f.run();assert.equal(f.broadcasts.length,3);
  t.diagnostic(JSON.stringify({fixture:"unpublished signed Bitcoin root and preserved escrow",ms:+(performance.now()-start).toFixed(2),existingPackageBytes:JSON.stringify(saved[0].event).length,newRootRecords:0,bitcoinTransactions:5,rootBroadcasts:1,coordinatorRequests:0,liveNetwork:false}));
 }finally{await f.close();}
});

test("an unpublished root without an exact signed source stays paused",async()=>{
 const incomplete=await fixture(true,"missing");try{
  await assert.rejects(incomplete.run(),/fully signed source is unavailable/);assert.equal(incomplete.broadcasts.length,0);
  assert.equal((await localRecovery(incomplete.account)).length,1);
 }finally{await incomplete.close();}
});

test("root backup failure and phrase recovery retain exact bytes, then reconcile a lost accepted response",async()=>{
 const f=await fixture(true,true);try{
  f.b.rejectWrites=true;await assert.rejects(f.run());assert.equal(f.broadcasts.length,0);
  const saved=(await localRecovery(f.account))[0],id=saved.event.id;
  f.b.rejectWrites=false;const recovered=await f.replicas.read(),account=crypto.randomUUID();
  validateBitcoinRecords(recovered,readExitPackage(f.material).sweepAddress);
  for(const [entity,{event,record,parts}]of recovered)await saveRecovery(account,{entity,event,parts,digest:recoveryDigest(record.payload),pending:1});
  const material=recovered.get(`exit:${f.material.outpoint}`)!.record.payload as ExitMaterial;
  const run=()=>executeSavedExit({account,key:f.key,replicas:f.replicas,material,records:recovered,provider:f.provider,feeWallet:f.feeWallet,abort:new AbortController(),feeRate:1,maxFee:10000,current:()=>{},authority:async()=>{},progress:()=>{}});
  f.lose();await assert.rejects(run(),/response lost/);assert.deepEqual(f.broadcasts[0],[f.source.root.hex]);
  await run();assert.equal(f.broadcasts.filter(values=>tx(values[0]).id===f.source.root.id).length,1);
  assert.equal((await localRecovery(account)).find(value=>value.event.id===id)!.event.id,id);
 }finally{await f.close();}
});

test("root publication rejects forged signatures, spent inputs, provider loss, inadequate fixed fees and handover after readback",async()=>{
 for(const mode of ["signature","spent","outage","fees","handover"] as const){
  const f=await fixture(true,true);try{
   if(mode==="signature"){
    const root=tx(f.source.root.hex),witness=root.getInput(0).finalScriptWitness!;witness[0][0]^=1;root.updateInput(0,{finalScriptWitness:witness},true);
    f.material.roots[root.id]=root.hex;
   }
   if(mode==="spent")f.spent.set(`${f.source.rootParent.id}:0`,"ff".repeat(32));
   if(mode==="outage")f.outage();
   const authority=async()=>{if(mode==="handover"&&f.a.writes.length&&f.b.writes.length)throw new Error("writer handed over after root backup");};
   await assert.rejects(f.run(new AbortController(),authority,10000,mode==="fees"?100:1),mode==="signature"?/signatures|prevouts/:mode==="spent"?/already spent/:mode==="outage"?/unavailable/:mode==="fees"?/root fee is below/:/handed over/);
   assert.equal(f.broadcasts.length,0);assert.equal(f.signatures,0);
  }finally{await f.close();}
 }
});

test("root publication waits for exact readback from both replicas, then rechecks writer authority",async()=>{
 const f=await fixture(true,true);let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),reading=new Promise<void>(resolve=>{entered=resolve;});
 try{
  const saved=[...f.records.values()][0];let handedOver=false;
  f.b.beforeRead=async filter=>{if(filter.ids?.includes(saved.event.id)){entered();await gate;}};
  const running=f.run(new AbortController(),async()=>{if(handedOver)throw new Error("stale writer after readback");});
  const rejected=assert.rejects(running,/stale writer after readback/);
  await reading;assert.ok(f.a.writes.includes(saved.event.id)&&f.b.writes.includes(saved.event.id));
  assert.equal(f.broadcasts.length,0);handedOver=true;release();await rejected;
  assert.equal(f.broadcasts.length,0);assert.equal(f.signatures,0);
 }finally{release();await f.close();}
});

test("SDK sponsorship previews exact fee inputs before consent and preserves root/escrow bytes",async t=>{
 const f=await fixture(true,true,true);try{
  const original=JSON.stringify(f.material),start=performance.now(),options=f.options();
  const {sponsorships: preview, feeBalance} = await prepareFeeSponsorship(options, f.source.root.id);
  const prepared = performance.now();
  assert.deepEqual(feeBalance, {confirmed: 0, pending: 0, reserved: 100000});
  assert.equal(preview.length,1);assert.equal(preview[0].parent,f.source.root.id);assert.ok(preview[0].inputs.length>=2);
  assert.equal(preview[0].inputs[0],`${f.source.root.id}:1`);assert.equal(preview[0].destination,f.feeWallet.address);
  assert.equal(f.broadcasts.length,0);assert.equal(f.signatures,1);
  await assert.rejects(executeSavedExit(options),/root fee is below/);assert.equal(f.broadcasts.length,0);
  await assert.rejects(executeSavedExit({...options,sponsorships:["ff".repeat(32)]}),/approval differs/);
  const result=await executeSavedExit({...options,sponsorships:preview.map(value=>value.child)});
  assert.equal(result.preserved,true);assert.equal(f.broadcasts.length,3);assert.equal(f.broadcasts[0][0],f.source.root.hex);
  assert.equal(tx(f.broadcasts[0][1]).id,preview[0].child);assert.equal(f.spent.has(f.material.outpoint),false);
  assert.equal(JSON.stringify(f.material),original);assert.equal(f.signatures,3);
  const saved=(await localRecovery(f.account)).filter(value=>decodeRecovery(f.key,value.event,value.parts).payload.sponsorship);
  t.diagnostic(JSON.stringify({fixture:"SDK P2A root fee sponsorship",prepareMs:+(prepared-start).toFixed(2),executeMs:+(performance.now()-prepared).toFixed(2),fee:preview[0].fee,additionalBytesPerReplica:JSON.stringify(saved[0].event).length,preparationBroadcasts:0,coordinatorRequests:0,liveNetwork:false}));
 }finally{await f.close();}
});

test("a fee checkpoint cannot clear pending or offer sponsorship after the wallet session changes",async()=>{
 const f=await fixture(true,true,true);try{
  const checkpoint=f.replicas.checkpoint.bind(f.replicas);
  let active=true;
  f.replicas.checkpoint=async(event,parts)=>{
   await checkpoint(event,parts);
   if(decodeRecovery(f.key,event,parts).payload.kind==="bitcoin-broadcast")active=false;
  };
  const current=()=>{if(!active)throw new Error("Wallet session changed.");};
  await assert.rejects(prepareFeeSponsorship({...f.options(),current},f.source.root.id),/Wallet session changed/);
  const pending=(await localRecovery(f.account)).find(row=>row.entity.startsWith("bitcoin:"));
  assert.equal(pending?.pending,1);
  assert.equal(f.broadcasts.length,0);
  f.replicas.checkpoint=checkpoint;
  await prepareFeeSponsorship(f.options(),f.source.root.id);
  const completed=(await localRecovery(f.account)).find(row=>row.entity===pending!.entity);
  assert.equal(completed?.event.id,pending!.event.id);
  assert.equal(completed?.pending,0);
  assert.equal(f.signatures,1);
 }finally{await f.close();}
});

test("sponsorship replica failure, phrase restore and a lost accepted reply retain the exact child without replacement",async()=>{
 const f=await fixture(true,true,true);try{
  const checkpoint=f.replicas.checkpoint.bind(f.replicas);
  f.replicas.checkpoint=async(event,parts)=>{if(decodeRecovery(f.key,event,parts).payload.kind==="bitcoin-broadcast")f.b.rejectWrites=true;return checkpoint(event,parts);};
  await assert.rejects(prepareFeeSponsorship(f.options(),f.source.root.id));assert.equal(f.signatures,1);assert.equal(f.broadcasts.length,0);
  f.replicas.checkpoint=checkpoint;f.b.rejectWrites=false;const recovered=await f.replicas.read(),account=crypto.randomUUID();
  for(const [entity,{event,record,parts}]of recovered)await saveRecovery(account,{entity,event,parts,digest:recoveryDigest(record.payload),pending:1});
  const material=recovered.get(`exit:${f.material.outpoint}`)!.record.payload as ExitMaterial;
  const options={...f.options(account),material,records:recovered};
  const {sponsorships: preview} = await prepareFeeSponsorship(options, f.source.root.id);
  assert.equal(f.signatures,1);
  const before=JSON.stringify((await localRecovery(account)).map(value=>value.event.id));f.lose();
  await assert.rejects(executeSavedExit({...options,sponsorships:preview.map(value=>value.child)}),/response lost/);
  assert.equal(f.broadcasts.length,1);assert.equal(JSON.stringify((await localRecovery(account)).map(value=>value.event.id)),before);
  await executeSavedExit({...options,sponsorships:preview.map(value=>value.child)});
  assert.equal(f.broadcasts.filter(values=>tx(values[0]).id===f.source.root.id).length,1);assert.equal(f.signatures,3);
 }finally{await f.close();}
});

test("an already published unconfirmed parent is sponsored through the same SDK fee journal",async()=>{
 const f=await fixture();try{
  const source=await queueRecovery(f.account,f.key,`exit:${f.material.outpoint}`,f.material),record=decodeRecovery(f.key,source.event,source.parts);
  f.records.set(source.entity,{event:source.event,parts:source.parts,record:{...record,payload:f.material}});
  const parent=readExitPackage(f.material).steps[0];assert.equal(parent.kind,"bump");if(parent.kind!=="bump")throw new Error("fixture parent missing");
  f.raws.set(parent.parentTxid,tx(parent.parentHex));f.status.add(parent.parentTxid);f.unconfirmed.add(parent.parentTxid);
  const options={...f.options(),feeRate:1};
  const {sponsorships: preview} = await prepareFeeSponsorship(options, parent.parentTxid);
  await executeSavedExit({...options,sponsorships:preview.map(value=>value.child)});
  assert.equal(f.broadcasts[0][0],parent.parentHex);assert.equal(f.broadcasts.length,2);assert.equal(f.signatures,2);
 }finally{await f.close();}
});

test("sponsorship refuses changed consent, stale writers, cap resets, spent inputs and fee replacement",async()=>{
 for(const mode of ["stale","budget","spent","rate","unconfirmed"] as const){
  const f=await fixture(true,true,true);try{
   const options=f.options();
   const {sponsorships: preview} = await prepareFeeSponsorship(options, f.source.root.id);
   const before=(await localRecovery(f.account)).map(value=>value.event.id);
   const consent={...options,sponsorships:preview.map(value=>value.child)};
   if(mode==="stale")consent.authority=async()=>{throw new Error("stale writer");};
   if(mode==="budget")consent.maxFee=0;
   if(mode==="rate")consent.feeRate=100;
   if(mode==="spent")f.spent.set(preview[0].inputs[1],"ff".repeat(32));
   if(mode==="unconfirmed")f.unconfirmed.add(preview[0].inputs[1].split(":")[0]);
   await assert.rejects(executeSavedExit(consent),mode==="stale"?/stale writer/:mode==="budget"?/fee budget/:mode==="spent"?/already spent/:mode==="unconfirmed"?/to confirm/:/no public RBF/);
   assert.equal(f.signatures,1);assert.equal(f.broadcasts.length,0);assert.deepEqual((await localRecovery(f.account)).map(value=>value.event.id),before);
  }finally{await f.close();}
 }
 const f=await fixture(true,true);try{await assert.rejects(prepareFeeSponsorship(f.options(),f.source.root.id),/no P2A/);assert.equal(f.signatures,0);}finally{await f.close();}
 const v2=await fixture(true,true,true,2);try{await assert.rejects(prepareFeeSponsorship(v2.options(),v2.source.root.id),/requires a saved v3 parent/);assert.equal(v2.signatures,0);assert.equal(v2.broadcasts.length,0);}finally{await v2.close();}
 const sweep=await fixture(false);try{
  await assert.rejects(prepareFeeSponsorship(sweep.options(),Object.keys(sweep.material.roots)[0]),/saved sweep needs fee replacement/);
  assert.equal(sweep.signatures,0);assert.equal((await localRecovery(sweep.account)).length,0);
 }finally{await sweep.close();}
});

test("sponsorship rejects altered SDK parents, foreign fee inputs and foreign change before saving",async()=>{
 for(const mode of ["parent","input","destination"] as const){
  const f=await fixture(true,true,true);try{
   const build=f.feeWallet.bumpAnchor.bind(f.feeWallet),foreign=await OnchainWallet.create(SingleKey.fromRandomBytes(),"mutinynet",arkOnly);
   f.feeWallet.bumpAnchor=async(...args)=>{
    const [parent,child]=await build(...args);if(mode==="parent")return [f.source.rootParent.hex,child];
    const changed=tx(child);
    if(mode==="destination")changed.updateOutput(0,{script:foreign.onchainP2TR.script!},true);
    else{
     const fund=new Transaction({version:2});fund.addInput({txid:"cc".repeat(32),index:0});fund.addOutput({script:foreign.onchainP2TR.script!,amount:100000n});
     f.raws.set(fund.id,fund);f.status.add(fund.id);changed.updateInput(1,{txid:fund.id,index:0},true);
    }
    return [parent,changed.hex];
   };
   await assert.rejects(prepareFeeSponsorship(f.options(),f.source.root.id),mode==="parent"?/changed its saved parent/:mode==="input"?/not owned/:/destination differs/);
   assert.equal((await localRecovery(f.account)).filter(value=>value.entity.startsWith("bitcoin:")).length,0);assert.equal(f.broadcasts.length,0);
  }finally{await f.close();}
 }
});

test("prepared recoveries reserve fee inputs through the existing journal before SDK selection",async()=>{
 const f=await fixture(true,true,true);try{
  const {sponsorships: first} = await prepareFeeSponsorship(f.options(), f.source.root.id);
  const account=crypto.randomUUID(),recovered=await f.replicas.read();
  for(const [entity,{event,record,parts}]of recovered)await saveRecovery(account,{entity,event,parts,digest:recoveryDigest(record.payload),pending:1});
  const restored={...f.options(account),material:recovered.get(`exit:${f.material.outpoint}`)!.record.payload as ExitMaterial,records:recovered};
  const second=await escrowExitFixture(f.owner,{},true,true);
  const material=await prepareEscrowExit(second.wallet,second.request,second.reader,f.feeWallet.address);
  f.raws.set(second.rootParent.id,second.rootParent);f.status.add(second.rootParent.id);
  const saved=await queueRecovery(account,f.key,`exit:${material.outpoint}`,material),record=decodeRecovery(f.key,saved.event,saved.parts);
  const records=new Map([[saved.entity,{event:saved.event,parts:saved.parts,record:{...record,payload:material}}]]),options={...f.options(account),material,records};
  await assert.rejects(prepareFeeSponsorship(options,second.root.id),/Available: 0 confirmed sats.*Reserved for saved fee transactions: 100000 sats/);
  const fund=new Transaction({version:2});fund.addInput({txid:"bd".repeat(32),index:0});fund.addOutput({script:f.feeWallet.onchainP2TR.script!,amount:100000n});
  f.raws.set(fund.id,fund);f.status.add(fund.id);
  const {sponsorships: next} = await prepareFeeSponsorship(options, second.root.id);
  assert.equal(next.length,1);assert.ok(!first[0].inputs.slice(1).some(point=>next[0].inputs.includes(point)));
  await executeSavedExit({...restored,sponsorships:first.map(value=>value.child)});
  await executeSavedExit({...options,sponsorships:next.map(value=>value.child)});
  assert.equal(f.broadcasts.filter(values=>tx(values[0]).id===second.root.id).length,1);
 }finally{await f.close();}
});


test("concurrent fee selection reserves distinct inputs before relay waits, including failed backups",async()=>{
 const f=await fixture();try{
  const extra=new Transaction();extra.addInput({txid:"09".repeat(32),index:0});extra.addOutput({script:f.feeWallet.onchainP2TR.script!,amount:100000n});f.raws.set(extra.id,extra);f.status.add(extra.id);
  const parents=readExitPackage(f.material).steps.filter(step=>step.kind==="bump");assert.equal(parents.length,2);
  for(const step of parents){const parent=tx(step.parentHex);f.raws.set(parent.id,parent);f.status.add(parent.id);}
  f.b.rejectWrites=true;
  const before=await Promise.allSettled(parents.map(step=>feeChild({...f.options(),feeRate:1},step.parentHex)));
  assert.ok(before.every(value=>value.status==="rejected"));
  const records=(await localRecovery(f.account)).filter(value=>value.entity.startsWith("bitcoin:"));assert.equal(records.length,2);
  const values=records.map(value=>decodeRecovery(f.key,value.event,value.parts).payload);
  const inputs=values.map(value=>{const child=tx(value.child as string),input=child.getInput(1);return `${hex(input.txid!)}:${input.index}`;});
  assert.equal(new Set(inputs).size,2);const signatures=f.signatures;
  f.b.rejectWrites=false;await Promise.all(parents.map(step=>feeChild({...f.options(),feeRate:1},step.parentHex)));
  assert.equal(f.signatures,signatures);assert.deepEqual((await localRecovery(f.account)).map(value=>value.event.id),records.map(value=>value.event.id));
 }finally{await f.close();}
});

test("one exact fee budget counts different graphs and failed checkpoints after restore",async()=>{
 const f=await fixture();try{
  const step=readExitPackage(f.material).steps[0];assert.equal(step.kind,"bump");if(step.kind!=="bump")throw new Error("missing parent");
  const [,probe]=await f.feeWallet.bumpAnchor(step.parentHex,1),scope={id:recoveryDigest({trade:crypto.randomUUID()}),limit:100000-Number(tx(probe).getOutput(0).amount)};
  // The scope is fixed before the first journaled reservation.
  const account=f.account,options={...f.options(account),feeRate:1,feeBudget:scope};
  f.b.rejectWrites=true;await assert.rejects(feeChild(options,step.parentHex));
  f.b.rejectWrites=false;const heads=await f.replicas.read(),restored=crypto.randomUUID();
  for(const [entity,head]of heads)await saveRecovery(restored,{entity,event:head.event,parts:head.parts,digest:recoveryDigest(head.record.payload),pending:1});
  const saved=await feeChild({...options,account:restored},step.parentHex);assert.equal(saved.fee,scope.limit);
  f.raws.set(step.parentTxid,tx(step.parentHex));f.status.add(step.parentTxid);
  const other=readExitPackage(f.material).steps[1];assert.equal(other.kind,"bump");if(other.kind!=="bump")throw new Error("missing second parent");
  const funding=new Transaction();funding.addInput({txid:"08".repeat(32),index:0});funding.addOutput({script:f.feeWallet.onchainP2TR.script!,amount:100000n});f.raws.set(funding.id,funding);f.status.add(funding.id);
  await assert.rejects(feeChild({...options,account:restored,material:{...f.material,package:f.material.package+" "}},other.parentHex),/cumulative fee budget/);
  await assert.rejects(feeChild({...options,account:restored,feeBudget:{...scope,limit:scope.limit+1}},step.parentHex),/budget cannot change/);
 }finally{await f.close();}
});
