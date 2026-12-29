import { test } from "node:test";
import assert from "node:assert/strict";
import { UnilateralExit, Transaction, deserializeExitPackage, createExitChainResolver, type IndexerProvider } from "@arkade-os/sdk";
import { captureExitAncestors, prepareEscrowExit, validateEscrowExit, exitIndexer } from "./escrow-exit";
import { escrowContract } from "./contracts";
import { readExitPackage } from "./exit";
import { escrowExitFixture } from "../../test/escrow-exit-fixture";
import { arkOnly } from "./ark";
import { hex, unhex } from "../protocol";

test("a publication exit binds the exact maker timeout",async()=>{
 const {request,coin}=await escrowExitFixture(undefined,{role:"maker_bond"});
 const {binding}=request;
 for(const penaltyAt of [undefined,0,499999999,0x100000000]){
  assert.throws(()=>escrowContract({...binding,penaltyAt}),/timelock/);
 }
 assert.notEqual(hex(escrowContract({...binding,penaltyAt:binding.penaltyAt!+1}).pkScript),coin.script);
});

for(const value of [5000,6173,10000])test(`background escrow capture preserves the exact ${value}-sat percentage bond`,async()=>{
 const fixture=await escrowExitFixture(undefined,{role:"maker_bond",maker:"seller",owner:"seller"},false,false,3,1,value);
 const material=await prepareEscrowExit(fixture.wallet,fixture.request,fixture.reader,"tb1pfixture");
 assert.equal(material.value,value);validateEscrowExit(material,readExitPackage(material));
 await assert.rejects(prepareEscrowExit(fixture.wallet,{...fixture.request,value:value+1},fixture.reader,"tb1pfixture"),/differs|policy/);
});

test("public SDK executor unrolls saved ancestors without participant cooperation and preserves the exact escrow",async t=>{
  const fixture=await escrowExitFixture();
  const material=await prepareEscrowExit(fixture.wallet,fixture.request,fixture.reader,"tb1pfixture");
  const pkg=readExitPackage(material);validateEscrowExit(material,pkg);
  assert.deepEqual(fixture.calls,{vtxos:1,chains:1,virtual:1,roots:1});
  assert.equal(pkg.steps.length,2);assert.ok(pkg.steps.every(step=>step.kind==="bump"));
  assert.equal(pkg.totals.recoveredSats,0);
  const transactions=new Map<string,string>(),broadcasts:string[][]=[];
  let observed=0;
  const provider={...arkOnly,
    async getTxStatus(id:string){if(!transactions.has(id)) throw new Error("not on-chain");return {confirmed:true as const,blockHeight:1,blockTime:1};},
    async broadcastTransaction(...raw:string[]){
      const tx=Transaction.fromRaw(unhex(raw[0]));
      transactions.set(tx.id,raw[0]);broadcasts.push(raw);return tx.id;
    },
  };
  // The fee child is synthetic: this verifies SDK control flow and principal
  // preservation, not CPFP fees/broadcast acceptance on a live Bitcoin network.
  const executor=new UnilateralExit.Executor(pkg,provider,{feeWallet:{async bumpAnchor(raw){return [raw,"fixture-fee-child"]; }},
    async onExitObserved(){observed++;}});
  const events=[];for await(const event of executor) events.push(event);
  assert.equal(broadcasts.length,2);assert.equal(observed,1);assert.ok(events.every(event=>event.kind!=="sweep"));
  const escrow=Transaction.fromRaw(unhex(transactions.get(fixture.request.txid)!));
  assert.equal(escrow.getOutput(0).amount,BigInt(fixture.request.value));assert.equal(hex(escrow.getOutput(0).script!),material.script);
  assert.ok([...transactions].every(([,raw])=>{
    const tx=Transaction.fromRaw(unhex(raw));
    return Array.from({length:tx.inputsLength},(_,i)=>hex(tx.getInput(i).txid!)).every(id=>id!==fixture.request.txid);
  }));
  t.diagnostic(JSON.stringify({fixture:"SDK escrow-preserving unroll",ancestorTransactions:2,participantSigningRequests:0,
    principalSweeps:0,preservedSats:fixture.request.value,liveNetwork:false}));
});

test("escrow capture rejects changed terms, missing ancestors and every terminal sweep",async()=>{
  const fixture=await escrowExitFixture();
  await assert.rejects(prepareEscrowExit(fixture.wallet,{...fixture.request,value:150001},fixture.reader,"destination"),/differs/);
  fixture.setMissing(true);
  await assert.rejects(prepareEscrowExit(fixture.wallet,fixture.request,fixture.reader,"destination"),/missing signed ancestors/);
  fixture.setMissing(false);
  const material=await prepareEscrowExit(fixture.wallet,fixture.request,fixture.reader,"destination");
  const pkg=deserializeExitPackage(material.package);
  assert.throws(()=>validateEscrowExit({...material,escrow:{...material.escrow,delaySeconds:4096}},pkg),/preserve/);
  pkg.steps.push({kind:"sweep",vtxo:material.outpoint,txid:"01".repeat(32),hex:"00",dependsOnTxid:fixture.request.txid,delay:{type:"seconds",value:2048}});
  assert.throws(()=>validateEscrowExit(material,pkg),/without a sweep or refund/);
  // An escrow already on Bitcoin still needs its policy binding, not a new
  // terminal sweep or an invented ancestor just to make a nonempty package.
  fixture.chain.splice(0,fixture.chain.length,{txid:fixture.request.txid,type:"INDEXER_CHAINED_TX_TYPE_COMMITMENT",spends:[],expiresAt:"0"});
  const onchain=fixture.signedTarget.clone();onchain.finalize();
  const anchored=await prepareEscrowExit(fixture.wallet,fixture.request,{...fixture.reader,async getRawTransaction(){return onchain.extract();}},"destination");
  assert.equal(readExitPackage(anchored).steps.length,0);
  validateEscrowExit(anchored,readExitPackage(anchored));
});

test("exit capture follows capped provider pages and deduplicates shared ancestry without downloading history in routine reads",async()=>{
 const calls:number[]=[],virtualCalls:number[]=[];
 const chain=Array.from({length:3},(_,i)=>({txid:String(i).padStart(64,"0"),type:"INDEXER_CHAINED_TX_TYPE_COMMITMENT" as const,spends:[],expiresAt:"0"}));
 const indexer={async getVtxoChain(_point:unknown,opts:{pageIndex:number}){
  calls.push(opts.pageIndex);
  return opts.pageIndex===0?{chain:[chain[0],chain[1]],page:{current:1,next:2,total:2}}:
    {chain:[chain[1],chain[2]],page:{current:2,next:2,total:2}};
 },async getVirtualTxs(_ids:string[],opts:{pageIndex:number}){
  virtualCalls.push(opts.pageIndex);
  return opts.pageIndex===0?{txs:["first"],page:{current:1,next:2,total:2}}:{txs:["second"],page:{current:2,next:2,total:2}};
 }} as unknown as IndexerProvider;
 const view=exitIndexer(indexer),resolver=createExitChainResolver({indexer:view});
 assert.deepEqual(await resolver.getVtxoChain({txid:chain[2].txid,vout:0}),chain);
 assert.deepEqual(calls,[0,2],"metadata controls the next request despite short pages");
 assert.deepEqual((await view.getVirtualTxs([chain[0].txid])).txs,["first","second"]);
 assert.deepEqual(virtualCalls,[0,2]);
 const bad=exitIndexer({async getVtxoChain(){return {chain:[chain[0]],page:{current:1,next:1,total:2}};}} as unknown as IndexerProvider);
 await assert.rejects(bad.getVtxoChain({txid:chain[0].txid,vout:0}),/bounded page/);
});

test("exit capture rejects conflicting ancestry, stalled transaction pages and an unbounded provider",async()=>{
 const point={txid:"01".repeat(32),vout:0};
 let reads=0;
 const view=exitIndexer({
   async getVtxoChain(_point:unknown,{pageIndex}:{pageIndex:number}){
     const entry={txid:point.txid,spends:[pageIndex?"other":"parent"],type:"INDEXER_CHAINED_TX_TYPE_ARK",expiresAt:"0"};
     return {chain:[entry],page:{current:pageIndex+1,next:pageIndex+2,total:2}};
   },
   async getVirtualTxs([id]:string[],{pageIndex}:{pageIndex:number}){
     reads++;
     if(id==="stalled")return {txs:[id],page:{current:1,next:2,total:3}};
     if(id==="empty")return {txs:[],page:{current:1,next:2,total:3}};
     return {txs:[id],page:{current:pageIndex+1,next:pageIndex+2,total:1000}};
   },
 } as unknown as IndexerProvider);
 await assert.rejects(view.getVtxoChain(point),/ancestry changed/);
 await assert.rejects(view.getVirtualTxs(["stalled"]),/bounded page/);
 assert.equal(reads,2);
 reads=0;
 await assert.rejects(view.getVirtualTxs(["empty"]),/bounded page/);
 assert.equal(reads,1);
 reads=0;
 await assert.rejects(view.getVirtualTxs(["endless"]),/bounded page/);
 assert.equal(reads,32);
});

test("exit capture splits transaction requests into batches of at most 100 IDs",async()=>{
 const ids=Array.from({length:201},(_,i)=>String(i).padStart(64,"0"));
 const batches:number[]=[];
 const view=exitIndexer({async getVirtualTxs(batch:string[],opts:{pageIndex:number;pageSize:number}){
   assert.deepEqual(opts,{pageIndex:0,pageSize:100});
   batches.push(batch.length);
   return {txs:batch};
 }} as unknown as IndexerProvider);
 assert.deepEqual((await view.getVirtualTxs(ids)).txs,ids);
 assert.deepEqual(batches,[100,100,1]);
});

test("exit collection closes an older signed parent omitted by the provider's ancestry list",async()=>{
 const f=await escrowExitFixture();
 f.chain.splice(1,1); // getVirtualTxs still serves the omitted signed tree.
 const material=await prepareEscrowExit(f.wallet,f.request,f.reader,"tb1pfixture");
 assert.equal(readExitPackage(material).steps.length,2);
 assert.equal(f.calls.virtual,2);
 assert.equal(f.calls.roots,1,"a virtual parent is never mistaken for a Bitcoin root");
});

test("a repeated signed ancestor cannot stand in for another requested transaction",async()=>{
  const f=await escrowExitFixture();
  f.transactions.set(f.signedAncestor.id,f.transactions.get(f.request.txid)!);
  // The SDK deduplicates by txid. A cached sibling response bypasses that step.
  await assert.rejects(captureExitAncestors(f.wallet,f.request,f.reader),/missing signed ancestors/);
  const siblings=new Map([[JSON.stringify([...f.transactions.keys()]),[...f.transactions.values()]]]);
  await assert.rejects(captureExitAncestors(f.wallet,f.request,f.reader,siblings),/unexpected ancestor/);
  assert.equal(f.calls.virtual,1);
  assert.equal(f.calls.roots,0);
});

test("the buyer never probes an undeclared parent on the Bitcoin explorer",async()=>{
  const f=await escrowExitFixture();
  f.chain.pop();
  await assert.rejects(captureExitAncestors(f.wallet,f.request,f.reader,undefined,{declaredRootsOnly:true}),/declared Bitcoin commitment/);
  assert.equal(f.calls.roots,0);
});

test("sibling output captures share signed transaction reads while checking both chains",async()=>{
  const f=await escrowExitFixture(), siblings=new Map<string,string[]>();
  for(const vout of [0,1])await captureExitAncestors(f.wallet,{txid:f.request.txid,vout},f.reader,siblings);
  assert.equal(f.calls.chains,2);
  assert.equal(f.calls.virtual,1);
});
