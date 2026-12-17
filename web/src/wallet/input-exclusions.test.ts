import {test} from "node:test";
import {parseSubmit} from "./psbt";
import assert from "node:assert/strict";
import {InMemoryBatchRegistrationRepository} from "@arkade-os/sdk";
import {reservedInputs,InputExclusions} from "./input-exclusions";
import "fake-indexeddb/auto";
import {financialOperations} from "./financial";
import {takeFundingFixture} from "../../test/trade-fixture";
import {offchainFixture} from "../../test/offchain-fixture";
import type {RecoveryHead} from "./recovery";

async function reservedTrade(){
  const sdk=await takeFundingFixture(),id=sdk.built.arkTx.id;
  const heads=new Map([[`financial:${id}:submit`,{record:{domain:"arket.recovery.v2",network:"mutinynet",entity:`financial:${id}:submit`,revision:1,parent:null,payload:sdk.submit}} as unknown as RecoveryHead]]);
  const operations=financialOperations(heads);
  return {sdk,id,operations};
}

test("one SDK intent boundary excludes retained inputs and rejects explicit conflicts before transport",async()=>{
  const {sdk,id,operations}=await reservedTrade();
  const inputs:{txid:string;vout:number}[]=[];
  const exclusions=new InputExclusions(()=>({operations,reservations:{inputs}}));
  const repo=exclusions.share(new InMemoryBatchRegistrationRepository());
  assert.deepEqual(await repo.getLockedVtxoOutpoints(),[{txid:sdk.root.id,vout:0}]);
  await assert.rejects(exclusions.checkSubmission(parseSubmit(sdk.request),repo,"payment"),/another saved operation/);
  assert.deepEqual(await repo.financialLocks(id),[]);
  await exclusions.checkSubmission(parseSubmit(sdk.request),repo,"funding");
  inputs.push({txid:sdk.root.id,vout:0});
  await assert.rejects(exclusions.checkSubmission(parseSubmit(sdk.request),repo,"funding"),/another saved operation/);
  inputs.pop();
  operations[0].status="observed";
  assert.deepEqual(reservedInputs(operations),[]);
  await repo[Symbol.asyncDispose]();
});

test("a scoped financial exception never excludes the matching native SDK reservation",async()=>{
 const {sdk,id,operations:[operation]}=await reservedTrade(),point={txid:sdk.root.id,vout:0};
 assert.throws(()=>reservedInputs([{...operation,stages:new Map()}]),/inputs cannot be established/);
 const native=new InMemoryBatchRegistrationRepository();
 native.getLockedVtxoOutpoints=async except=>except===id?[]:[point];
 const repository=new InputExclusions(()=>({operations:[operation],reservations:{inputs:[]}})).share(native);
 assert.deepEqual(await repository.financialLocks(id),[point]);
 assert.deepEqual(await repository.getLockedVtxoOutpoints(id),[point]);
 assert.deepEqual(await repository.getLockedVtxoOutpoints(),[point,point]);
 await repository[Symbol.asyncDispose]();
});

test("exact dispatch rejects a native SDK reservation and fails closed if its repository is unavailable",async t=>{
  const sdk=await offchainFixture(),repository=new InMemoryBatchRegistrationRepository(),exclusions=new InputExclusions(()=>undefined);
  t.mock.method(repository,"getBatchRegistrationsPage",async (filter:Parameters<typeof repository.getBatchRegistrationsPage>[0])=>{
    assert.deepEqual(filter?.containingInputs,[{txid:sdk.root.id,vout:0}]);
    return {items:[{state:"waiting_for_batch"}]} as never;
  });
  await assert.rejects(exclusions.checkSubmission(parseSubmit(sdk.request),repository,"payment"),/saved SDK settlement/);
  t.mock.method(repository,"getBatchRegistrationsPage",async()=>{throw new Error("fixture read failure");});
  await assert.rejects(exclusions.checkSubmission(parseSubmit(sdk.request),repository,"payment"),/fixture read failure/);
});

test("unknown financial inputs block both selection and exact dispatch",async()=>{
  const {sdk,operations:[operation]}=await reservedTrade();
  const exclusions=new InputExclusions(()=>({operations:[{...operation,stages:new Map()}],reservations:{inputs:[]}}));
  const repository=exclusions.share(new InMemoryBatchRegistrationRepository());
  try{
    await assert.rejects(exclusions.ordinaryCoins([{txid:sdk.root.id,vout:0}],repository),/inputs cannot be established/);
    await assert.rejects(exclusions.checkSubmission(parseSubmit(sdk.request),repository,"payment"),/inputs cannot be established/);
  }finally{await repository[Symbol.asyncDispose]();}
});
