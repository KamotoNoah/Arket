import {test} from "node:test";
import assert from "node:assert/strict";
import {InMemoryIntentRepository,Intent} from "@arkade-os/sdk";
import {reservedInputs,InputExclusions} from "./input-exclusions";
import "fake-indexeddb/auto";
import {arkSnapshot} from "./ark";
import {emptyArkBalance} from "../../test/ark-fixture";
import {financialOperations,type FinancialOperation} from "./financial";
import {offchainFixture} from "../../test/offchain-fixture";
import type {RecoveryHead} from "./recovery";

test("one SDK intent boundary excludes retained inputs and rejects explicit conflicts before transport",async()=>{
  const sdk=await offchainFixture(),id=sdk.built.arkTx.id;
  const heads=new Map([[`financial:${id}:submit`,{record:{domain:"arket.recovery.v2",network:"mutinynet",entity:`financial:${id}:submit`,revision:1,parent:null,payload:{stage:"submit",request:sdk.request}}} as unknown as RecoveryHead]]);
  const operations=financialOperations(heads);
  const inputs:{txid:string;vout:number}[]=[];
  const exclusions=new InputExclusions(()=>({operations,reservations:{inputs}}));
  const repo=exclusions.share(new InMemoryIntentRepository());
  assert.deepEqual(await repo.getLockedVtxoOutpoints(),[{txid:sdk.root.id,vout:0}]);
  await assert.rejects(exclusions.checkSubmission(sdk.request,repo,"payment"),/another saved operation/);
  assert.deepEqual(await repo.financialLocks(id),[]);
  const saved={stage:"submit" as const,request:sdk.request,payment:{destination:"retained",owned:[]}};
  await exclusions.checkSubmission(sdk.request,repo,saved);
  inputs.push({txid:sdk.root.id,vout:0});
  await assert.rejects(exclusions.checkSubmission(sdk.request,repo,saved),/another saved operation/);
  inputs.pop();
  operations[0].status="observed";
  assert.deepEqual(reservedInputs(operations),[]);
  await repo[Symbol.asyncDispose]();
});

test("a scoped financial exception never excludes the matching native SDK reservation",async()=>{
 const sdk=await offchainFixture(),id=sdk.built.arkTx.id,point={txid:sdk.root.id,vout:0};
 const operation={id,status:"uncertain",stages:new Map([["submit",{stage:"submit",request:sdk.request}]])} as FinancialOperation;
 const native=new InMemoryIntentRepository();
 native.getLockedVtxoOutpoints=async except=>except===id?[]:[point];
 const repository=new InputExclusions(()=>({operations:[operation],reservations:{inputs:[]}})).share(native);
 assert.deepEqual(await repository.financialLocks(id),[point]);
 assert.deepEqual(await repository.getLockedVtxoOutpoints(id),[point]);
 assert.deepEqual(await repository.getLockedVtxoOutpoints(),[point,point]);
 await repository[Symbol.asyncDispose]();
});

test("exact dispatch rejects a native SDK reservation and fails closed if its repository is unavailable",async t=>{
  const sdk=await offchainFixture(),repository=new InMemoryIntentRepository(),exclusions=new InputExclusions(()=>undefined);
  t.mock.method(repository,"getBatchRegistrationsPage",async (filter:Parameters<typeof repository.getBatchRegistrationsPage>[0])=>{
    assert.deepEqual(filter?.containingInputs,[{txid:sdk.root.id,vout:0}]);
    return {items:[{state:"waiting_for_batch"}]} as never;
  });
  await assert.rejects(exclusions.checkSubmission(sdk.request,repository,"payment"),/saved SDK settlement/);
  t.mock.method(repository,"getBatchRegistrationsPage",async()=>{throw new Error("fixture read failure");});
  await assert.rejects(exclusions.checkSubmission(sdk.request,repository,"payment"),/fixture read failure/);
});

test("batch exclusions retain original inputs and omit the signed message input",async()=>{
  const sdk=await offchainFixture();
  const inputs=sdk.inputs.map(input=>({...input,status:{confirmed:true},forfeitTapLeafScript:input.tapLeafScript,proofTapLeafScript:input.tapLeafScript}));
  const proof=Intent.create({type:"register",onchain_output_indexes:[],valid_at:0,expire_at:0,cosigners_public_keys:[]},inputs,sdk.outputs);
  const operation={id:proof.id,status:"uncertain",stages:new Map([["boarding",{stage:"boarding",request:{intent:{proof:btoa(String.fromCharCode(...proof.toPSBT()))}}}]])} as FinancialOperation;
  assert.deepEqual(reservedInputs([operation]),[{txid:sdk.root.id,vout:0}]);
  assert.throws(()=>reservedInputs([{...operation,stages:new Map()}]),/inputs cannot be established/);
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
