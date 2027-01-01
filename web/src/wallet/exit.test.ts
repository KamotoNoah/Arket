import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateSecretKey } from "nostr-tools/pure";
import {
  Transaction,SingleKey,type Wallet,type NormalizedExtendedVirtualCoin,OnchainWallet,
} from "@arkade-os/sdk";
import { requireExitCoverage,mergeExitRoots,savedExit,savedExitMaterials,exitCollectionReader,verifyExitMaterial,verifyExitGraph } from "./exit";
import { arkOnly } from "./ark";
import {psbtString,financialPSBT,parseSubmit} from "./psbt";
import {offchainFixture} from "../../test/offchain-fixture";
import { queueRecovery,saveRecovery,recoveryRecord } from "./recovery-store";
import { recoveryDigest, recoveryBundle, recoveryHeads, RecoveryReplicas } from "./recovery";
import { RecoveryOutbox } from "./recovery-outbox";
import { ExitCollector, type ExitStatus } from "./exit-collector";
import {escrowExitFixture} from "../../test/escrow-exit-fixture";
import {prepareEscrowExit} from "./escrow-exit";
import { ownedExit } from "../../test/owned-exit-fixture";
import { hex, type Trade } from "../protocol";
import { type TradeDetails } from "../trade/model";
import { escrowBacking } from "./escrow-backing";

test("the exit reader finds the covered output without reading a financial transaction",async t=>{
  const sdk=await offchainFixture(),key=generateSecretKey(),account=crypto.randomUUID();
  try{
    const value=(await ownedExit(sdk)).value,[txid,vout]=value.outpoint.split(":");
    const saved=await queueRecovery(account,key,`exit:${recoveryDigest(value)}`,value);
    const get=IDBObjectStore.prototype.get;
    const reads=t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,...args:Parameters<typeof get>){
      return get.apply(this,args);
    });
    const found=await savedExit(account,key,txid,Number(vout));
    assert.deepEqual(reads.mock.calls.map(call=>call.arguments[0]),[`exit:${value.outpoint}`]);
    assert.equal(found?.saved.event.id,saved.event.id);
    assert.deepEqual(found?.value,value);
  }finally{key.fill(0);}
});

test("independent background collections retain exact packages without forking the output's recovery",async()=>{
  const sdk=await offchainFixture(),key=generateSecretKey(),account=crypto.randomUUID();
  const first=(await ownedExit(sdk)).value,second=(await ownedExit(sdk)).value;
  assert.notEqual(recoveryDigest(first),recoveryDigest(second));
  const original=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:`exit:${first.outpoint}`,revision:1,parent:null,payload:first}).event;
  const collected=await queueRecovery(account,key,`exit:${recoveryDigest(second)}`,second);
  const archive=recoveryHeads(key,[collected.event,original]);
  assert.equal(archive.size,2);
  const packages=savedExitMaterials(archive);
  assert.equal(packages.length,2);
  assert.equal(packages[0].package,first.package,"relay order cannot replace the original graph");
  const [txid,vout]=first.outpoint.split(":");
  assert.equal((await savedExit(account,key,txid,Number(vout)))?.value.package,second.package,"indexed collection is reused locally");
  const bad=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:collected.entity,revision:1,parent:null,payload:{...second,value:second.value+1}}).event;
  assert.throws(()=>savedExitMaterials(recoveryHeads(key,[bad])),/identity/);
  assert.throws(()=>recoveryHeads(key,[original,recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:`exit:${first.outpoint}`,revision:1,parent:null,payload:second}).event]),/fork/);
});


test("dispatch exit coverage binds original selected inputs locally and rejects absent, pending or changed material",async()=>{
  const sdk=await offchainFixture();
  const account=crypto.randomUUID(),key=generateSecretKey();
  const {value,destination}=await ownedExit(sdk);
  const [input]=parseSubmit(sdk.request).inputs;
  assert.equal(input.txid,sdk.root.id);
  assert.notEqual(input.txid,sdk.built.arkTx.getInput(0).txid && hex(sdk.built.arkTx.getInput(0).txid!));
  const entity=`exit:${value.outpoint}`;
  const originalFetch=globalThis.fetch;
  let networkReads=0;
  globalThis.fetch=async()=>{networkReads++;throw new Error("coverage must stay local");};
  try {
    await assert.rejects(requireExitCoverage(account,key,sdk.request,destination),/missing/);
    const record=await queueRecovery(account,key,entity,value);
    await assert.rejects(requireExitCoverage(account,key,sdk.request,destination),/missing/);
    await saveRecovery(account,{...record,pending:0});
    await requireExitCoverage(account,key,sdk.request,destination);
    await assert.rejects(requireExitCoverage(account,key,sdk.request,"another wallet"),/destination/);
    for(const change of [{value:value.value+1},{script:"5120"+"00".repeat(32)},{outpoint:`${input.txid}:1`}]){
      const payload={...value,...change};
      const event=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload}).event;
      await saveRecovery(account,{entity,event,digest:recoveryDigest(payload),pending:0});
      await assert.rejects(requireExitCoverage(account,key,sdk.request,destination),/coverage differs/);
    }
    await saveRecovery(account,{...record,pending:0});
    const corrupted=financialPSBT(sdk.request.signedArkTx);
    const witness=corrupted.getInput(0).witnessUtxo!;
    corrupted.updateInput(0,{witnessUtxo:{...witness,amount:witness.amount+1n}},true);
    await assert.rejects(requireExitCoverage(account,key,{...sdk.request,signedArkTx:psbtString(corrupted)},destination),/binding differs/);
    assert.equal((await recoveryRecord(account,entity))!.event.id,record.event.id);
    assert.equal(networkReads,0);
  } finally {globalThis.fetch=originalFetch;key.fill(0);}
});

// A loaded qualification worker took 179 s to sign, save and read the
// thousand packages. Keep this profile below the 240 s worker watchdog.
test("measure complete local exit passes with 100 and 1000 saved outputs and concurrent unchanged hints",{timeout:225000},async t=>{
  const sdk=await offchainFixture(),account=crypto.randomUUID(),key=generateSecretKey();
  const replicas=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"], key);
  const outbox=new RecoveryOutbox(account,replicas);
  // Only these two public wallet fields are used for already-covered outputs.
  const wallet={identity:sdk.identity,onchainProvider:arkOnly} as unknown as Wallet;
  const coins:NormalizedExtendedVirtualCoin[]=[];
  let status:ExitStatus|undefined,reads=0,network=0,bytes=0;
  let collector:ExitCollector|undefined;
  const fetch=globalThis.fetch;
  try {
    const started=performance.now();
    const destination=(await OnchainWallet.create(sdk.identity,"mutinynet",arkOnly)).address;
    const tapTree=sdk.script.encode();
    for(let i=0;i<1000;i++) {
      const root=new Transaction({version:2});root.addInput({txid:"01".repeat(32),index:i});
      root.addOutput({script:sdk.script.pkScript,amount:150000n});
      const {value}=await ownedExit(sdk,root,destination),entity=`exit:${value.outpoint}`;
      const event=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload:value}).event;
      await saveRecovery(account,{entity,event,digest:recoveryDigest(value),pending:0});
      bytes+=event.content.length;
      coins.push({txid:root.id,vout:0,value:value.value,script:value.script,createdAt:new Date(),isUnrolled:false,
        status:{confirmed:true},tapTree,
        forfeitTapLeafScript:sdk.script.leaves[0],proofTapLeafScript:sdk.script.leaves[0],
        isSwept:false,isPreconfirmed:false,isSpent:false,spentBy:"",commitmentTxIds:[root.id]});
    }
    t.diagnostic(JSON.stringify({fixture:"signed exit packages",outputs:coins.length,setupMs:Math.round(performance.now()-started)}));
    const get=IDBObjectStore.prototype.get;
    t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,...args:Parameters<typeof get>) {
      if(this.name==="records") reads++;
      return get.apply(this,args);
    });
    globalThis.fetch=async()=>{network++;throw new Error("unchanged fixture must stay local");};
    for(const count of [100,1000]) {
      collector=new ExitCollector(wallet,account,key,outbox,()=>true,()=>true,next=>{status=next;});
      for(const pass of ["cold","unchanged"] as const) {
        reads=0;
        const start=performance.now();
        for(let hint=0;hint<20;hint++) collector.update(coins.slice(0,count));
        await collector.flush();
        const elapsedMs=performance.now()-start;
        assert.equal(status?.backedUp,count);assert.equal(status?.missing,0);
        // Every keyed read authenticates/decrypts/parses its package; a warm
        // unchanged hint has no keyed reads and authenticates zero packages.
        assert.equal(reads,pass==="cold"?count:0);assert.equal(network,0);
        t.diagnostic(JSON.stringify({fixture:"local saved exit pass, Node + fake IndexedDB",outputs:count,pass,hints:20,
          samples:1,elapsedMs:+elapsedMs.toFixed(2),recordReads:reads,authenticatedPackages:reads,networkRequests:network,
          meanEncryptedBytes:Math.round(bytes/coins.length)}));
      }
      if(count===100) {
        reads=0;collector.update(coins.slice(0,101));await collector.flush();
        assert.equal(reads,1);assert.equal(status?.backedUp,101);
      }
      await collector.close();
    }
  } finally {await collector?.close();outbox.close();replicas.close();globalThis.fetch=fetch;key.fill(0);}
});

test("exit cache invalidates changed record IDs/bindings and replacement sessions, but not replica flags or eligibility hints",async t=>{
  const sdk=await offchainFixture(),account=crypto.randomUUID(),key=generateSecretKey();
  const {value}=await ownedExit(sdk),entity=`exit:${value.outpoint}`;
  const replicas=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"], key);
  // Do not run replication: this test exercises pending -> acknowledged locally.
  const outbox=new RecoveryOutbox(account,replicas);t.mock.method(outbox,"wake",()=>{});
  const wallet={identity:sdk.identity,onchainProvider:arkOnly} as unknown as Wallet;
  const coin:NormalizedExtendedVirtualCoin={...sdk.inputs[0],script:value.script,isPreconfirmed:false,
    forfeitTapLeafScript:sdk.inputs[0].tapLeafScript,proofTapLeafScript:sdk.inputs[0].tapLeafScript,
    createdAt:new Date(),isUnrolled:false,status:{confirmed:true},isSwept:false,
    isSpent:false,spentBy:"",commitmentTxIds:[sdk.root.id]};
  let status:ExitStatus|undefined,reads=0,onRead:(()=>void)|undefined;
  const make=(actor=account,secret=key)=>new ExitCollector(wallet,actor,secret,outbox,()=>true,()=>true,next=>{status=next;});
  let collector=make();
  const original=await queueRecovery(account,key,entity,value);
  const get=IDBObjectStore.prototype.get;
  t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,...args:Parameters<typeof get>){
    if(this.name==="records") {reads++;const hint=onRead;onRead=undefined;hint?.();}return get.apply(this,args);
  });
  try {
    collector.update([coin]);await collector.flush();assert.equal(reads,1);assert.equal(status?.pending,1);
    assert.equal(status?.coveredSats,"0");
    await saveRecovery(account,{...original,pending:0});
    reads=0;await collector.flush();assert.equal(reads,0);assert.equal(status?.backedUp,1);
    assert.equal(status?.coveredSats,String(coin.value));
    // Immutable verification never substitutes for fresh mutable eligibility.
    collector.update([{...coin,isPreconfirmed:true,isSpent:true}]);
    await collector.flush();assert.equal(reads,0);
    const replacement=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload:value}).event;
    await saveRecovery(account,{entity,event:replacement,digest:recoveryDigest(value),pending:0});
    reads=0;await collector.flush();assert.equal(reads,1);assert.equal(status?.backedUp,1);
    reads=0;collector.update([{...coin,value:coin.value+1}]);await collector.flush();
    assert.equal(reads,1);assert.equal(status?.missing,1);
    assert.equal(status?.coveredSats,"0");
    reads=0;collector.update([coin]);await collector.flush();assert.equal(reads,1);assert.equal(status?.backedUp,1);
    // A newer binding arrives while the old package lookup is in flight. Its
    // result must not populate the new entry or swallow the requested pass.
    await collector.close();collector=make();reads=0;
    onRead=()=>{for(let i=0;i<20;i++) collector.update([{...coin,value:coin.value+1}]);};
    collector.update([coin]);await collector.flush();assert.equal(reads,2);assert.equal(status?.missing,1);
    reads=0;collector.update([coin]);await collector.flush();assert.equal(reads,1);assert.equal(status?.backedUp,1);
    // Restore/session replacement discards the cache even for unchanged IDs.
    await collector.close();collector=make();reads=0;collector.update([coin]);await collector.flush();assert.equal(reads,1);
    await collector.close();
    const other=crypto.randomUUID(),otherKey=generateSecretKey();
    const event=recoveryBundle(otherKey,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload:value}).event;
    await saveRecovery(other,{entity,event,digest:recoveryDigest(value),pending:0});
    collector=make(other,otherKey);reads=0;collector.update([coin]);await collector.flush();assert.equal(reads,1);
    await collector.close();otherKey.fill(0);
  } finally {await collector.close();outbox.close();replicas.close();key.fill(0);}
});


test("saved future roots merge only their exact broadcast witness completion",()=>{
  const root=new Transaction({version:2});
  root.addInput({txid:"01".repeat(32),index:0});
  root.addOutput({script:Uint8Array.from([0x51]),amount:1000n});
  const signed=root.clone();signed.updateInput(0,{finalScriptWitness:[new Uint8Array(64).fill(1)]},true);
  const unsigned=hex(root.unsignedTx),complete=signed.hex,id=root.id;
  for(const invalid of [complete.toUpperCase(),complete+"0",complete.slice(0,-2)+"zz"])
    assert.throws(()=>mergeExitRoots({},{[id]:invalid}));
  for(const copies of [[unsigned,complete],[complete,unsigned],[complete,complete]]){
    const roots:Record<string,string>={};
    for(const copy of copies)mergeExitRoots(roots,{[id]:copy});
    assert.equal(roots[id],complete);
  }
  const altered=signed.clone();altered.updateInput(0,{finalScriptWitness:[new Uint8Array(64).fill(2)]},true);
  assert.throws(()=>mergeExitRoots({[id]:complete},{[id]:altered.hex}),/conflicting/);
  const different=new Transaction({version:2});different.addInput({txid:"02".repeat(32),index:0});different.addOutput({script:Uint8Array.from([0x51]),amount:1000n});
  assert.throws(()=>mergeExitRoots({[id]:unsigned},{[id]:hex(different.unsignedTx)}),/identity differs/);
  assert.throws(()=>mergeExitRoots({}, {["ff".repeat(32)]:complete}),/identity differs/);
  const feeChanged=new Transaction({version:2});feeChanged.addInput({txid:"01".repeat(32),index:0});feeChanged.addOutput({script:Uint8Array.from([0x51]),amount:999n});
  assert.throws(()=>mergeExitRoots({[id]:unsigned},{[id]:hex(feeChanged.unsignedTx)}),/identity differs/);
});


async function loadVerifier(){
 if("arketVerifyExitForNetwork" in globalThis)return;
 await import(new URL("../../public/wasm_exec.js",import.meta.url).href);
 const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
 const go=new runtime.Go();void go.run((await WebAssembly.instantiate(await (await import("node:fs/promises")).readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);
}

test("bounded collection retains explicit escrow targets across trade hints and shares Bitcoin roots",async t=>{
 await loadVerifier();
 const identity=SingleKey.fromRandomBytes(),f=await escrowExitFixture(identity,{role:"maker_bond",owner:"seller"},false,false,3,3);
 let statuses=0,hold=false,entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
 const reader={...f.reader,async getTxStatus(){statuses++;if(hold){hold=false;entered();await gate;}return {confirmed:true as const,blockTime:1,blockHeight:1};}};
 const wallet={...f.wallet,identity,onchainProvider:reader} as unknown as Wallet;
 const address=(await OnchainWallet.create(identity,"mutinynet",reader)).address;
 const requests=[0,1,2].map(vout=>({...f.request,vout}));
 t.mock.method(Date,"now",()=>1800000000000);
 const original=[];
 for(const request of requests){const value=await prepareEscrowExit(wallet,request,reader,address);await verifyExitMaterial(value,undefined,reader);original.push(value);}
 assert.equal(f.calls.roots,3);assert.equal(statuses,3);
 const account=crypto.randomUUID(),key=generateSecretKey(),replicas=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"], key),outbox=new RecoveryOutbox(account,replicas);
 t.mock.method(outbox,"wake",()=>{});let state:ExitStatus|undefined;
 const collector=new ExitCollector(wallet,account,key,outbox,()=>true,()=>true,value=>{state=value;});
 try{
  collector.update([],[requests[0]]);hold=true;const collecting=collector.flush(requests.slice(1));
  await started;
  // Passive trade capture contains only the wallet's own output. It must not
  // erase the peer graphs explicitly required by the current preparation.
  collector.update([],[requests[0]],f.request.binding.tradeID);release();await collecting;
  assert.equal(f.calls.roots,4,"one shared raw-root download for the three new graphs");assert.equal(statuses,4);
  assert.equal(state?.pending,3);assert.equal(state?.missing,0);
  for(const [i,request]of requests.entries()){
   const found=await savedExit(account,key,request.txid,request.vout);assert.ok(found);
   assert.deepEqual(found.value,original[i],"pass-scoped reads preserve exact graph bytes");await verifyExitGraph(found.value);
  }
  collector.update([],[requests[0]],f.request.binding.tradeID);await collector.flush();
  assert.equal(state?.pending,1,"later trade hints retire the completed explicit targets normally");
  await collector.flush(requests);assert.equal(state?.pending,3);
  const fresh=exitCollectionReader(reader,()=>true);await fresh.getRawTransaction(f.root.id);await fresh.getTxStatus(f.root.id);
  assert.equal(f.calls.roots,5);assert.equal(statuses,5,"a later batch observes the provider again");
  await assert.rejects(collector.flush([{...requests[0],txid:"ff".repeat(32)}]),/signed ancestors/);
  await collector.flush(requests); // Unrelated failed capture cannot gate these saved graphs.
  const throttled={async getTxStatus(){throw Object.assign(new Error("Too many requests"),{status:429});}};
  await assert.rejects(verifyExitMaterial(original[1],undefined,throttled),
    (error:unknown)=>(error as {issue?:{kind:string}}).issue?.kind==="bitcoin_unavailable");
  const corrupt=structuredClone(original[1]);corrupt.value++;
  await assert.rejects(verifyExitMaterial(corrupt,undefined,exitCollectionReader(reader,()=>true)),/match/);
  t.diagnostic(JSON.stringify({fixture:"three distinct escrow outputs, shared Bitcoin root",graphs:3,before:{rawReads:3,statusReads:3},after:{rawReads:1,statusReads:1},identicalGraphs:true,financialEffects:0}));
 }finally{release();await collector.close();outbox.close();replicas.close();key.fill(0);}
});

test("collection reader discards failed observations, bounds retained roots and rejects a closed session",async()=>{
 let reads=0,statuses=0,current=true,fail=true,release!:()=>void;
 const provider={...arkOnly,async getRawTransaction(){reads++;if(fail)throw new Error("offline");return Uint8Array.of(1);},
  async getTxStatus(){statuses++;if(fail)throw new Error("offline");return {confirmed:false as const};}};
 const view=exitCollectionReader(provider,()=>current);
 await assert.rejects(view.getRawTransaction("a"),/offline/);await assert.rejects(view.getTxStatus("a"),/offline/);fail=false;
 const results=await Promise.all([view.getRawTransaction("a"),view.getRawTransaction("a")]);results[0][0]=9;
 assert.equal(results[1][0],1);assert.equal((await view.getRawTransaction("a"))[0],1);
 await Promise.all([view.getTxStatus("a"),view.getTxStatus("a")]);assert.equal(reads,2);assert.equal(statuses,2);
 for(let i=0;i<129;i++)await view.getRawTransaction(String(i));
 const count=reads;await view.getRawTransaction("128");assert.equal(reads,count+1,"reads beyond the bounded map are not retained");
 const gate=new Promise<void>(done=>{release=done;});
 const pending=exitCollectionReader({...provider,async getRawTransaction(){await gate;return Uint8Array.of(1);}},()=>current).getRawTransaction("held");
 await Promise.resolve();current=false;release();await assert.rejects(pending,/session ended/);
 const before=reads;await assert.rejects(view.getRawTransaction("a"),/session ended/);assert.equal(reads,before);
});

test("closing a collector during a root read installs no graph in the replacement session",async t=>{
 const identity=SingleKey.fromRandomBytes(),f=await escrowExitFixture(identity);
 let entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(done=>{entered=done;}),gate=new Promise<void>(done=>{release=done;});
 const reader={...f.reader,async getRawTransaction(id:string){entered();await gate;return f.reader.getRawTransaction(id);}};
 const wallet={...f.wallet,identity,onchainProvider:reader} as unknown as Wallet;
 const account=crypto.randomUUID(),key=generateSecretKey(),replicas=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"], key),outbox=new RecoveryOutbox(account,replicas);
 t.mock.method(outbox,"wake",()=>{});let publications=0;
 const collector=new ExitCollector(wallet,account,key,outbox,()=>true,()=>true,()=>{publications++;});
 try{
  collector.update([],[f.request]);const work=collector.flush();await started;await collector.close();
  const before=publications;release();await work;assert.equal(publications,before);
  assert.equal(await savedExit(account,key,f.request.txid,f.request.vout),undefined);
 }finally{release();await collector.close();outbox.close();replicas.close();key.fill(0);}
});

test("buyer verifies the exact seller path once and follows only publicly spent Bitcoin outputs",async t=>{
 await loadVerifier();
 const f=await escrowExitFixture(),{keys,tradeID,generation,delaySeconds}=f.request.binding;
 const trade={id:tradeID,maker_role:"buyer",state:"matched"} as Trade;
 const bitcoinAddress=(await OnchainWallet.create(SingleKey.fromRandomBytes(),"mutinynet",f.reader)).address;
 const lock={...f.coin,role:"taker_bond" as const};
 const d={generation,delay:delaySeconds,operator:keys.operator,arbiter:keys.arbiter,
   maker:{key:keys.buyer,bitcoinAddress},taker:{key:keys.seller},locks:[lock]} as unknown as TradeDetails;
 const other=new Transaction();
 other.addInput({txid:f.signedAncestor.id,index:0});
 other.addOutput({script:Uint8Array.of(0x51),amount:150000n});
 const publicReads:string[]=[],results:boolean[]=[];
 let confirmed=false,active=true,now=Date.now();
 t.mock.method(Date,"now",()=>now);
 const reader={...f.reader,
   async getTxStatus(){return confirmed?{confirmed:true as const,blockHeight:1,blockTime:1}:{confirmed:false as const};},
   async getRawTransaction(id:string){return id===other.id?Buffer.from(other.hex,"hex"):f.reader.getRawTransaction(id);}};
 const wallet={...f.wallet,onchainProvider:reader} as unknown as Wallet;
 const spent=new Map<string,string|undefined>();
 const check=escrowBacking(wallet,async id=>{
   publicReads.push(id);
   return [{spent:spent.has(id),txid:spent.get(id)}];
 },()=>active,(_id,_key,conflict)=>results.push(conflict));
 await Promise.all([check(trade,d),check(trade,d)]);
 await check({...trade,state:"funded"},d);
 assert.deepEqual(f.calls,{chains:1,virtual:1,roots:1,vtxos:0});
 assert.deepEqual(publicReads,[f.root.id]);
 assert.deepEqual(results,[false]);
 const refresh=()=>{now+=61_000;return check(trade,d);};
 spent.set(f.root.id,undefined);
 await refresh();
 spent.set(f.root.id,other.id);
 confirmed=true;
 await refresh(); // Real spender transaction, wrong prevout.
 assert.deepEqual(results,[false]);
 spent.set(f.root.id,f.signedAncestor.id);
 spent.set(f.signedAncestor.id,other.id);
 confirmed=false;
 await refresh();
 assert.deepEqual(results,[false]);
 confirmed=true;
 await refresh();
 assert.deepEqual(results,[false,true]);
 assert.equal(publicReads.includes(f.signedTarget.id),false);
 spent.clear();
 await refresh();
 assert.deepEqual(results,[false,true,false]);
 assert.equal(f.calls.chains,1);
 await check(trade,{...d,locks:[{...lock,value:lock.value+1}]});
 assert.equal(f.calls.chains,2,"changed output terms invalidate the path");
 assert.equal(results.length,3,"invalid proof is inconclusive");
 const reads=f.calls.roots;
 const pending=check(trade,d);
 active=false;
 await pending;
 assert.equal(results.length,3,"a closed wallet discards outstanding evidence");
 assert.equal(f.calls.roots,reads,"a late indexer response cannot start a Bitcoin read");
});
