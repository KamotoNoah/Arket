import {test} from "node:test";
import assert from "node:assert/strict";
import {InMemoryIntentRepository,Intent} from "@arkade-os/sdk";
import {reservedInputs,sharedIntentRepository,assertUnreserved,assertSdkInputsUnlocked,retainedIntentInputs} from "./input-exclusions";
import "fake-indexeddb/auto";
import {sdkIntents,arkSnapshot} from "./ark";
import {emptyArkBalance} from "../../test/ark-fixture";
import {financialOperations,type FinancialOperation} from "./financial";
import {offchainFixture} from "../../test/offchain-fixture";
import type {RecoveryHead} from "./recovery";

test("one SDK intent boundary excludes retained inputs and rejects explicit conflicts before transport",async()=>{
  const sdk=await offchainFixture(),id=sdk.built.arkTx.id;
  const heads=new Map([[`financial:${id}:submit`,{record:{domain:"arket.recovery.v2",network:"mutinynet",entity:`financial:${id}:submit`,revision:1,parent:null,payload:{stage:"submit",request:sdk.request}}} as unknown as RecoveryHead]]);
  const operations=financialOperations(heads),repo=sharedIntentRepository(new InMemoryIntentRepository(),()=>operations);
  assert.deepEqual(await repo.getLockedVtxoOutpoints(),[{txid:sdk.root.id,vout:0}]);
  assert.throws(()=>assertUnreserved(sdk.request,operations),/another saved operation/);
  assert.doesNotThrow(()=>assertUnreserved(sdk.request,operations,id));
  operations[0].status="observed";
  assert.deepEqual(reservedInputs(operations),[]);
  await repo[Symbol.asyncDispose]();
});

test("a scoped financial exception never excludes the matching native SDK reservation",async()=>{
 const sdk=await offchainFixture(),id=sdk.built.arkTx.id,point={txid:sdk.root.id,vout:0};
 const operation={id,status:"uncertain",stages:new Map([["submit",{stage:"submit",request:sdk.request}]])} as FinancialOperation;
 const native=new InMemoryIntentRepository();
 native.getLockedVtxoOutpoints=async except=>except===id?[]:[point];
 const repository=sharedIntentRepository(native,()=>[operation]);
 assert.deepEqual(await repository.getLockedVtxoOutpoints(undefined,id),[point]);
 assert.deepEqual(await repository.getLockedVtxoOutpoints(),[point,point]);
 await repository[Symbol.asyncDispose]();
});

test("exact dispatch rejects a native SDK reservation and fails closed if its repository is unavailable",async t=>{
  const sdk=await offchainFixture(),repository=new InMemoryIntentRepository();
  t.mock.method(repository,"getBatchRegistrationsPage",async (filter:Parameters<typeof repository.getBatchRegistrationsPage>[0])=>{
    assert.deepEqual(filter?.containingInputs,[{txid:sdk.root.id,vout:0}]);
    return {items:[{state:"waiting_for_batch"}]} as never;
  });
  await assert.rejects(assertSdkInputsUnlocked(sdk.request,repository),/saved SDK settlement/);
  t.mock.method(repository,"getBatchRegistrationsPage",async()=>{throw new Error("fixture read failure");});
  await assert.rejects(assertSdkInputsUnlocked(sdk.request,repository),/fixture read failure/);
});

test("batch exclusions retain original inputs and omit the signed message input",async()=>{
  const sdk=await offchainFixture();
  const inputs=sdk.inputs.map(input=>({...input,status:{confirmed:true},forfeitTapLeafScript:input.tapLeafScript,proofTapLeafScript:input.tapLeafScript}));
  const proof=Intent.create({type:"register",onchain_output_indexes:[],valid_at:0,expire_at:0,cosigners_public_keys:[]},inputs,sdk.outputs);
  const operation={id:proof.id,status:"uncertain",stages:new Map([["boarding",{stage:"boarding",request:{intent:{proof:btoa(String.fromCharCode(...proof.toPSBT()))}}}]])} as FinancialOperation;
  assert.deepEqual(reservedInputs([operation]),[{txid:sdk.root.id,vout:0}]);
  assert.throws(()=>reservedInputs([{...operation,stages:new Map()}]),/inputs cannot be established/);
});

test("current SDK batch storage opens independently of the former version-5 database",async()=>{
  const account=crypto.randomUUID(),name=`arket.v1.sdk.${account}.intents`;
  const point={txid:"ab".repeat(32),vout:2};
  const old=await new Promise<IDBDatabase>((resolve,reject)=>{
    const request=indexedDB.open(name,5);
    request.onupgradeneeded=()=>request.result.createObjectStore("intents",{keyPath:"intentTxId"}).put({intentTxId:"retained",state:"waiting_for_batch",intentVtxos:[point]});
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  });
  old.close();
  const repository=sdkIntents(account);
  try{
    assert.deepEqual(await repository.getLockedVtxoOutpoints(),[]);
    assert.deepEqual(await retainedIntentInputs(name),[point]);
    const shared=sharedIntentRepository(repository,()=>[],()=>retainedIntentInputs(name));
    assert.deepEqual(await shared.getLockedVtxoOutpoints(),[point]);
    assert.equal((await indexedDB.databases()).find(db=>db.name===name)?.version,5);
    assert.equal((await indexedDB.databases()).find(db=>db.name===`arket.v1.sdk.${account}.batches`)?.version,1);
  }finally{await repository[Symbol.asyncDispose]();}
});

test("missing retained storage is not created; malformed known bindings remain fenced",async()=>{
  const name=crypto.randomUUID();
  assert.deepEqual(await retainedIntentInputs(name),[]);
  assert.equal((await indexedDB.databases()).some(db=>db.name===name),false);
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
    const request=indexedDB.open(name,5);
    request.onupgradeneeded=()=>request.result.createObjectStore("intents").put({intentVtxos:[]},"unknown");
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  });
  db.close();
  await assert.rejects(retainedIntentInputs(name),/bindings are incomplete/);
});

test("unknown retained input bindings preserve observed total without advertising usable coins",async()=>{
  let selectionReads=0;
  const snapshot=await arkSnapshot({getAddress:async()=>"observed address",getContractManager:async()=>({getContractsWithVtxos:async()=>[]}),
    getSpendableVtxos:async()=>{selectionReads++;throw new Error("must not select unknown inputs");},
    getBalance:async()=>({...emptyArkBalance(),total:5000,available:5000}),
  } as never,false);
  assert.equal(snapshot.totalSats,"5000");assert.equal(snapshot.availableSats,"0");
  assert.deepEqual(snapshot.coins,[]);assert.equal(selectionReads,0);
});
