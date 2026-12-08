import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {Transaction} from "@arkade-os/sdk";
import {bitcoinDisputeFixture} from "../../test/bitcoin-dispute-fixture";
import {sealBitcoinDispute,retainBitcoinDispute} from "./bitcoin-dispute";
import {executeBitcoinDispute} from "./bitcoin-dispute-execution";
import {localRecovery,recoveryDigest} from "./recovery-store";
import {RecoveryReplicas} from "./recovery";
import {relayFixture} from "../../test/relay-fixture";
import {arkOnly} from "./ark";

await import(new URL("../../public/wasm_exec.js",import.meta.url).href);
const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
const go=new runtime.Go();void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);
test("one dispute invocation verifies once and groups root reads while fresh outcome checks remain",async()=>{
 let verifications=0; const runtime=globalThis as any, originalVerify=runtime.arketVerifyExit; runtime.arketVerifyExit=(...args:any[])=>{verifications++;return originalVerify(...args);};
 const f=await bitcoinDisputeFixture(),a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
 const known=new Map([[f.root.id,f.root.hex],[f.coin.id,f.coin.hex]]);let submissions=0;const reads=new Map<string,number>();const count=(kind:string,id:string)=>{const key=kind+":"+id;reads.set(key,(reads.get(key)??0)+1);};
 const provider={...arkOnly,async getFeeRate(){return 1;},async getChainTip(){return {height:1000,time:1000000,hash:"aa".repeat(32)};},
  async getTxStatus(id:string){count("status",id);if(!known.has(id))throw Object.assign(Error("missing"),{status:404});return {confirmed:true as const,blockHeight:100,blockTime:1};},
  async getRawTransaction(id:string){count("raw",id);assert.ok(known.has(id));return Uint8Array.from(Buffer.from(known.get(id)!,"hex"));},
  async getTxOutspends(id:string){count("spends",id);if(!known.has(id))throw Object.assign(Error("missing"),{status:404});return Array.from({length:Transaction.fromRaw(Uint8Array.from(Buffer.from(known.get(id)!,"hex"))).outputsLength},(_,index)=>{
   const txid=id===f.root.id&&known.has(f.parent.id)?f.parent.id:known.has(f.child.id)&&(id===f.coin.id||id===f.parent.id&&index===3)?f.child.id:undefined;
   return txid?{spent:true,txid}:{spent:false};
  });},
  async broadcastTransaction(...transactions:string[]){submissions++;assert.deepEqual(transactions,[f.value.parent,f.value.child]);known.set(f.parent.id,f.value.parent);known.set(f.child.id,f.value.child);return f.parent.id;},
 };
 try{
  await retainBitcoinDispute(f.trade,await sealBitcoinDispute(f.trade,f.value,f.arbiterSecret,"buyer"),f.buyer,()=>{});
  const options={keys:f.buyer,trade:f.trade,packageID:recoveryDigest(f.value),replicas,
   intents:{getLockedVtxoOutpoints:async()=>[{txid:"ee".repeat(32),vout:0}]},provider,abort:new AbortController(),current:()=>{},progress:()=>{}};
  verifications=0;
  const result=await executeBitcoinDispute(options);
  assert.equal(result.observation.state,"confirmed");assert.equal(submissions,1);assert.equal(verifications,5);assert.equal(reads.get("raw:"+f.root.id),1);assert.ok((reads.get("spends:"+f.root.id)??0)>=2,"dispatch and final observation each read current spends");
  assert.equal((await localRecovery(f.buyer.accountID)).length,1);
 }finally{replicas.close();await a.close();await b.close();f.close();}
});
