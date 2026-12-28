import {psbtString,financialPSBT} from "./psbt";
import "fake-indexeddb/auto";
import {ProviderConfirmationRequired} from "./types";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { Transaction,serializeExitPackage,buildOffchainTx,P2A,SingleKey,DelegateVtxo,DelegateContractHandler } from "@arkade-os/sdk";
import { escrowExitFixture } from "../../test/escrow-exit-fixture";
import { relayFixture } from "../../test/relay-fixture";
import { FinancialJournal, FundingAdmissionRefused, financialOperations, journaledOffchainProvider, localFinancialReservations, resumeFinancial, validateFunding } from "./financial";
import {reservedInputs} from "./input-exclusions";
import {takeFundingFixture} from "../../test/trade-fixture";
import {details,fundingTarget} from "../trade/model";
import {escrowContract} from "./contracts";
import { savedExitMaterials, verifyExitGraph, saveEscrowExit } from "./exit";
import {onchainAddress} from "./ark";
import {prepareEscrowExit} from "./escrow-exit";
import { RecoveryOutbox } from "./recovery-outbox";
import { recoveryDigest, RecoveryReplicas, decodeRecovery, recoveryHeads } from "./recovery";
import { localRecovery, queueRecovery, recoveryRecord, retainServiceAttempt, saveRecovery } from "./recovery-store";
import { COORDINATOR, NETWORK, hex, unhex } from "../protocol";
import { CoordinatorChannel, savedServiceAttempt } from "../service";

// Exercise the production btcd verifier, not a mock cryptographic verdict.
const runtimeURL=new URL("../../public/wasm_exec.js",import.meta.url).href;
await import(runtimeURL);
const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
const go=new runtime.Go();
const wasm=await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject);
void go.run(wasm.instance);

async function fixture() {
  const sdk=await takeFundingFixture(),funding=sdk.funding;
  const key=generateSecretKey();
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url],key);
  const account=crypto.randomUUID(),journal=new FinancialJournal(account,key);
  await journal.prepareFunding(sdk.request,funding);
  const id=sdk.built.arkTx.id;
  const observe=async()=>sdk.finalized.has(id);
  const reconcile=async()=>sdk.pending.get(id);
  const provider=journaledOffchainProvider(sdk.transport,journal,async()=>{},reconcile,observe);
  const submit=()=>provider.submitTx(sdk.request.signedArkTx,sdk.request.checkpointTxs);
  const sign=async()=>Promise.all((await journal.response(id))!.signedCheckpointTxs.map(async encoded=>
    psbtString(await sdk.identity.sign(financialPSBT(encoded)))));
  return {sdk,a,b,replicas,account,key,journal,funding,id,provider,observe,reconcile,submit,sign,
    async close(){replicas.close();await a.close();await b.close();key.fill(0);}};
}

test("only the exact publication or take can execute, while unknown saved funding still reserves inputs",async()=>{
  const key=generateSecretKey();
  try{
    const {funding,request,built,root}=await takeFundingFixture();
    validateFunding(request,funding);
    assert.equal(hex(built.arkTx.getOutput(1).script!),hex(P2A.script));
    const phantom={vout:1,script:"6a20"+"ab".repeat(32),value:150};
    assert.throws(()=>validateFunding(request,{...funding,subdust:phantom}),/subdust change differs/);
    const [[script,contract]]=Object.entries(funding.contracts);
    assert.throws(()=>validateFunding(request,{...funding,contracts:{}}),/input locators/);
    assert.throws(()=>validateFunding(request,{...funding,contracts:{...funding.contracts,["ab".repeat(34)]:contract}}),/HD locators/);
    const extra={...funding,owned:[1]};
    assert.throws(()=>validateFunding(request,extra),/exact wallet contracts/);
    const other=await takeFundingFixture();
    const foreign=Object.values(other.funding.contracts)[0].descriptor;
    assert.throws(()=>validateFunding(request,{...funding,contracts:{[script]:{...contract,descriptor:foreign}}}),/HD locators/);
    const {member:_,...unbound}=funding;
    assert.throws(()=>validateFunding(request,unbound as typeof funding),/signed publication or take/);
    const {standing,...incomplete}=funding;
    assert.throws(()=>validateFunding(request,incomplete as typeof funding),/standing authorization/);
    assert.throws(()=>validateFunding(request,{...funding,standing:{...standing,box:""}}),/standing authorization/);
    const unsupported={...funding,snapshot:{...funding.snapshot,state:"funded" as const}};
    assert.throws(()=>validateFunding(request,unsupported),/unavailable/);
    const conflicting={...funding,action:"publish"};
    assert.throws(()=>validateFunding(request,conflicting),/exact wallet contracts/);
    const forged={...funding,targets:[{vout:0},{vout:1}]};
    assert.throws(()=>validateFunding(request,forged),/exact wallet contracts/);
    const member={...funding.member,generation:crypto.randomUUID()};
    assert.throws(()=>validateFunding(request,{...funding,member}),/signed publication or take/);
    const previous=crypto.randomUUID();
    await queueRecovery(previous,key,`financial:${built.arkTx.id}:submit`,{stage:"submit",protocol:"arket.market.v1",request,funding:unsupported});
    const reservations=await localFinancialReservations(previous,key);
    assert.deepEqual(reservedInputs(reservations),[{txid:root.id,vout:0}]);
  }finally{key.fill(0);}
});

test("definitive admission refusal releases only its current inputs after a durable commit",async t=>{
  const account=crypto.randomUUID(),key=generateSecretKey();
  try{
    const rejected=await takeFundingFixture(),lost=await takeFundingFixture();
    const journal=new FinancialJournal(account,key);
    await journal.prepareFunding(lost.request,lost.funding);
    const lostTransport=journaledOffchainProvider({...lost.transport,async submitTx(tx,cps){
      await lost.transport.submitTx(tx,cps);
      throw new Error("lost submission reply");
    }},journal,async()=>{},async()=>undefined,async()=>false);
    await assert.rejects(lostTransport.submitTx(lost.request.signedArkTx,lost.request.checkpointTxs),/lost submission reply/);

    const row=await journal.prepareFunding(rejected.request,rejected.funding);
    const refuses=async()=>{throw new FundingAdmissionRefused(new Error("refused admission"),()=>{});};
    const provider=(j:FinancialJournal)=>journaledOffchainProvider(rejected.transport,j,refuses,async()=>undefined,async()=>false);
    const submit=(j:FinancialJournal)=>provider(j).submitTx(rejected.request.signedArkTx,rejected.request.checkpointTxs);
    const put=IDBObjectStore.prototype.put;
    const fault=t.mock.method(IDBObjectStore.prototype,"put",function(this:IDBObjectStore,value:any,key?:IDBValidKey){
      if(value?.entity?.endsWith(":admission-refused")){this.transaction.abort();throw new DOMException("cleanup failed","AbortError");}
      return put.call(this,value,key);
    });
    await assert.rejects(submit(journal),/cleanup failed|Could not save recovery record/);
    fault.mock.restore();
    assert.equal((await recoveryRecord(account,row.entity))!.dispatch?.state,"prepared");
    const reopened=new FinancialJournal(account,key,await localFinancialReservations(account,key));
    assert.equal(reservedInputs(reopened.operations.values()).length,2);
    await assert.rejects(submit(reopened),/refused admission/);
    assert.equal((await recoveryRecord(account,row.entity))!.dispatch?.state,"refused");
    const retained=await localFinancialReservations(account,key);
    assert.deepEqual(reservedInputs(retained),[{txid:lost.root.id,vout:0}]);
    assert.equal((await recoveryRecord(account,`financial:${lost.built.arkTx.id}:submit`))!.dispatch?.state,"attempted");
    const restored=new FinancialJournal(account,key,retained);
    await assert.rejects(submit(restored),/refused before submission/);
    assert.equal(rejected.calls.submit.length,0);
    assert.equal(lost.calls.submit.length,1);
  }finally{key.fill(0);}
});

test("a maker refusal cannot release a different or superseded dispatch attempt",async()=>{
  const sdk=await takeFundingFixture(),key=generateSecretKey(),account=crypto.randomUUID();
  const channel=new CoordinatorChannel({network:NETWORK,coordinator:COORDINATOR,service:getPublicKey(key),relays:["ws://127.0.0.1:1"]});
  try{
    const {member,snapshot}=sdk.funding,d=details(snapshot);
    const draft={...snapshot,state:"draft" as const,maker_role:"buyer" as const,maker:member.actor,taker:undefined,
      details:JSON.stringify({...d,maker:d.taker,taker:undefined})};
    const target=fundingTarget(draft,member.actor);
    const built=buildOffchainTx(sdk.inputs,[{script:escrowContract(target.binding).pkScript,amount:BigInt(target.value)}],sdk.serverUnrollScript);
    const request={signedArkTx:psbtString(await sdk.identity.sign(built.arkTx)),checkpointTxs:built.checkpoints.map(psbtString)};
    const journal=new FinancialJournal(account,key),id=built.arkTx.id;
    const record=await journal.prepareFunding(request,{...sdk.funding,snapshot:draft});
    await journal.attempt(record);
    const retain=async()=>{
      const attempt=savedServiceAttempt(channel.prepare("execute",request));
      await retainServiceAttempt(account,record.entity,record.event.id,attempt);
      return (await recoveryRecord(account,record.entity))!;
    };
    const first=await retain(),submit=await journal.saved(id,"submit");
    assert.ok(submit?.stage==="submit");
    const refuse=(row:typeof first,attempt:{id:string;digest:string})=>journal.refuseAdmission(id,submit,row,()=>{},attempt);
    const attempt=first.service!.request;
    await assert.rejects(refuse(first,{...attempt,digest:"00".repeat(32)}),/exact current submission/);
    const second=await retain();
    await assert.rejects(refuse(second,attempt),/exact current submission/);
    await assert.rejects(refuse(first,attempt),/dispatch changed/);
    assert.equal(reservedInputs(await localFinancialReservations(account,key)).length,1);
    await refuse(second,second.service!.request);
    assert.equal(reservedInputs(await localFinancialReservations(account,key)).length,0);
  }finally{channel.close();key.fill(0);}
});

test("trade finalization saves exact bytes locally before transport without waiting for exit capture or relay copies",async t=>{
  const f=await fixture();
  try {
    const finalize=f.sdk.transport.finalizeTx;
    const network=t.mock.method(globalThis,"fetch",async()=>assert.fail("No graph lookup during dispatch."));
    f.a.rejectWrites=true;f.b.rejectWrites=true;
    await f.submit();const cps=await f.sign();
    t.mock.method(f.sdk.transport,"finalizeTx",async(id:string,checkpoints:string[])=>{
      const record=(await recoveryRecord(f.account,`financial:${id}:finalize`))!;
      assert.equal(record.pending,1);
      assert.equal(record.dispatch?.state,"attempted");
      const phase=decodeRecovery(f.key,record.event,record.parts).payload;
      assert.deepEqual(phase.request,{arkTxid:id,finalCheckpointTxs:cps});
      assert.equal(phase.protocol,"arket.market.v1");
      assert.equal("exits" in phase,false);
      await finalize(id,checkpoints);
    });
    await f.provider.finalizeTx(f.id,cps);
    assert.equal(f.sdk.calls.finalize.length,1);
    assert.equal(network.mock.callCount(),0);
    const heads=recoveryHeads(f.key,(await localRecovery(f.account)).map(record=>record.event));
    assert.equal(financialOperations(heads)[0].status,"observed");
    assert.deepEqual(savedExitMaterials(heads),[]);
  } finally {await f.close();}
});

test("background escrow capture checks original signed ancestors and reuses the exact saved package",async()=>{
  const fixture=await escrowExitFixture(),account=crypto.randomUUID(),key=generateSecretKey();
  const {request}=fixture,binding=request.binding;
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url],key);
  const outbox=new RecoveryOutbox(account,replicas);
  try {
    const destination=await onchainAddress(SingleKey.fromRandomBytes());
    const exit=await prepareEscrowExit(fixture.wallet,request,fixture.reader,destination);
    const pkg=await verifyExitGraph(exit);
    const row=await queueRecovery(account,key,`exit:${recoveryDigest(exit)}`,exit);
    const heads=recoveryHeads(key,[row.event]);
    assert.deepEqual(savedExitMaterials(heads),[exit]);
    await saveEscrowExit(async()=>assert.fail("must reuse captured material"),account,key,
      request,binding.keys[binding.owner],pkg.sweepAddress,outbox,()=>true);
    assert.ok(a.records.has(row.event.id)&&b.records.has(row.event.id));
    const step=pkg.steps.find(step=>step.kind==="bump");
    assert.ok(step?.kind==="bump");
    const parent=Transaction.fromRaw(Uint8Array.from(Buffer.from(step.parentHex,"hex")));
    const witness=parent.getInput(0).finalScriptWitness!.map(item=>item.slice());
    witness.find(item=>item.length===64||item.length===65)![0]^=1;
    parent.updateInput(0,{finalScriptWitness:witness},true);
    assert.equal(parent.id,step.parentTxid);
    step.parentHex=parent.hex;
    await assert.rejects(verifyExitGraph({...exit,package:serializeExitPackage(pkg)}),/graph verification/);
  } finally {outbox.close();replicas.close();await a.close();await b.close();key.fill(0);}
});

test("altered escrow policy, trade or generation prevents a submission",async()=>{
  const f=await fixture();
  try {
    const {snapshot}=f.funding,d=details(snapshot);
    for(const changed of [{...snapshot,details:JSON.stringify({...d,delay:4096})},{...snapshot,id:crypto.randomUUID()},
      {...snapshot,details:JSON.stringify({...d,generation:crypto.randomUUID()})}])
      await assert.rejects(f.journal.prepareFunding(f.sdk.request,{...f.funding,snapshot:changed}));
    assert.equal(f.sdk.calls.submit.length,0);
    assert.equal(f.sdk.calls.finalize.length,0);
  } finally {await f.close();}
});

test("an unobserved interrupted escrow finalize stays uncertain and never dispatches again",async()=>{
  const f=await fixture();
  try {
    await f.submit();const cps=await f.sign();let attempts=0;
    const transport={...f.sdk.transport,async finalizeTx(){attempts++;throw new Error("transport interrupted");}};
    const provider=journaledOffchainProvider(transport,f.journal,async()=>{},f.reconcile,async()=>false);
    await assert.rejects(provider.finalizeTx(f.id,cps),/transport interrupted/);
    const record=(await recoveryRecord(f.account,`financial:${f.id}:finalize`))!;
    assert.equal(record.dispatch?.state,"attempted");
    await assert.rejects(provider.finalizeTx(f.id,cps),ProviderConfirmationRequired);
    assert.equal(attempts,1);
    assert.equal((await recoveryRecord(f.account,record.entity))!.event.id,record.event.id);
  } finally {await f.close();}
});

test("lost submit response and interrupted finalize resume exact saved operation without blind resubmission",async()=>{
  const f=await fixture();
  try {
    const lostSubmit={...f.sdk.transport,async submitTx(tx:string,cps:string[]) {
      await f.sdk.transport.submitTx(tx,cps);throw new Error("lost submit response");
    }};
    const first=journaledOffchainProvider(lostSubmit,f.journal,async()=>{},f.reconcile,f.observe);
    await assert.rejects(first.submitTx(f.sdk.request.signedArkTx,f.sdk.request.checkpointTxs),/lost submit/);
    const lostFinal={...f.sdk.transport,async finalizeTx(id:string,cps:string[]) {
      await f.sdk.transport.finalizeTx(id,cps);throw new Error("lost finalize response");
    }};
    const provider=journaledOffchainProvider(lostFinal,f.journal,async()=>{},f.reconcile,f.observe);
    let signs=0;
    const sign=async(tx:Transaction)=>{signs++;return f.sdk.identity.sign(tx,[0]);};
    await assert.rejects(resumeFinancial(await f.journal.phase(f.id,"submit"),provider,hex(f.sdk.operatorKey),sign),/lost finalize/);
    assert.equal(signs,1);
    const saved=(await recoveryRecord(f.account,`financial:${f.id}:finalize`))!;
    // Phrase-only restore: no invented prepared/acknowledged dispatch evidence.
    const account=crypto.randomUUID();
    const outbox=new RecoveryOutbox(f.account,f.replicas);
    try {await outbox.flush();} finally {outbox.close();}
    const heads=recoveryHeads(f.key,[...f.a.records.values()]);
    for(const [entity,{event,record}] of heads)
      await saveRecovery(account,{entity,event,digest:recoveryDigest(record.payload),pending:0});
    const restored=new FinancialJournal(account,f.key,financialOperations(heads));
    const retry=journaledOffchainProvider(f.sdk.transport,restored,async()=>{},f.reconcile,f.observe);
    await resumeFinancial(await restored.phase(f.id,"submit"),retry,hex(f.sdk.operatorKey),async()=>{throw new Error("must not sign again");});
    assert.equal(f.sdk.calls.submit.length,1);assert.equal(f.sdk.calls.finalize.length,1);
    assert.equal((await recoveryRecord(account,saved.entity))!.event.id,saved.event.id);
    assert.equal((await restored.saved(f.id,"observed"))?.stage,"observed");
  } finally {await f.close();}
});

test("SDK residual anchor value is not implicit marketplace fee consent", async () => {
  const f = await fixture();
  try {
    const built = buildOffchainTx(f.sdk.inputs,[{...f.sdk.outputs[0],amount:149000n}], f.sdk.serverUnrollScript);
    const request = {signedArkTx:psbtString(await f.sdk.identity.sign(built.arkTx)),checkpointTxs:built.checkpoints.map(psbtString)};
    await assert.rejects(f.journal.prepareFunding(request, f.sdk.fundingFor(149000)), /unbound output/);
    assert.equal(f.sdk.calls.submit.length, 0);
    assert.equal(f.sdk.calls.finalize.length, 0);
  } finally { await f.close(); }
});

// The SDK parks change below the server dust limit as OP_RETURN plus the
// wallet's own vtxo key instead of a spendable output. That is bound change,
// not an unbound output: locking a deposit must not strand behind it.
test("sub-dust parked change is bound change, not an unbound output", async () => {
  const f = await fixture();
  try {
    const parked = "6a20" + hex(await f.sdk.identity.xOnlyPublicKey());
    const outputs = [
      {script: escrowContract(fundingTarget(f.funding.snapshot,f.funding.member.actor).binding).pkScript, amount: 149_850n},
      {script: unhex(parked), amount: 150n},
    ];
    const built = buildOffchainTx(f.sdk.inputs, outputs, f.sdk.serverUnrollScript);
    for (let i = 0; i < built.arkTx.outputsLength; i++)
      if (hex(built.arkTx.getOutput(i).script!) === hex(P2A.script)) built.arkTx.updateOutput(i, {amount: 0n});
    const request = {signedArkTx: psbtString(await f.sdk.identity.sign(built.arkTx)), checkpointTxs: built.checkpoints.map(psbtString)};
    const funding = {...f.sdk.fundingFor(149850), subdust: {vout: 1, script: parked, value: 150}};
    // Exact binding: accepted, dispatched and finalized like any funding.
    await f.journal.prepareFunding(request, funding);
    const provider=journaledOffchainProvider(f.sdk.transport,f.journal,async()=>{},f.reconcile,async()=>f.sdk.finalized.has(pendingId));
    let pendingId="";
    const submitted = await provider.submitTx(request.signedArkTx, request.checkpointTxs);
    pendingId=submitted.arkTxid;
    const cps = await Promise.all((await f.journal.response(submitted.arkTxid))!.signedCheckpointTxs.map(async encoded =>
      psbtString(await f.sdk.identity.sign(financialPSBT(encoded)))));
    await provider.finalizeTx(submitted.arkTxid, cps);
    const final = await f.journal.saved(submitted.arkTxid, "finalize");
    if (final?.stage !== "finalize") throw new Error("missing final");
    assert.equal(final.protocol,"arket.market.v1");
    assert.deepEqual(final.request.finalCheckpointTxs,cps);
    assert.throws(()=>validateFunding(request,f.sdk.fundingFor(149850)),/unbound output/);
    // The approved script and amount both have to match.
    await assert.rejects(f.journal.prepareFunding(request, {...funding, subdust: {vout: 1, script: "6a20" + "ab".repeat(32), value: 150}}), /subdust change differs|unbound output/);
    await assert.rejects(f.journal.prepareFunding(request, {...funding, subdust: {vout: 1, script: parked, value: 149}}), /subdust change differs/);
    // Parked change must stay genuinely sub-dust and distinct.
    await assert.rejects(f.journal.prepareFunding(request, {...funding, subdust: {vout: 1, script: parked, value: 500}}), /change binding/);
    await assert.rejects(f.journal.prepareFunding(request, {...funding, subdust: {vout: 0, script: parked, value: 150}}), /change binding/);
  } finally { await f.close(); }
});

// Wallets created with the delegate service park change in a delegate
// contract, not a default one. Funding must bind it exactly like any other
// owned change output instead of rejecting it as unbound.
test("delegate-wallet change is bound owned change, not an unbound output", async () => {
  const f = await fixture();
  try {
    const delegateKey = await SingleKey.fromRandomBytes().xOnlyPublicKey();
    const changeScript = new DelegateVtxo.Script({
      pubKey: await f.sdk.identity.xOnlyPublicKey(),
      serverPubKey: await f.sdk.operatorIdentity.xOnlyPublicKey(),
      delegatePubKey: delegateKey,
      csvTimelock: {type: "seconds", value: 86_016n},
    });
    const params=DelegateContractHandler.serializeParams(changeScript.options);
    const outputs = [
      {script: escrowContract(fundingTarget(f.funding.snapshot,f.funding.member.actor).binding).pkScript, amount: 149_000n},
      {script: changeScript.pkScript, amount: 1_000n},
    ];
    const built = buildOffchainTx(f.sdk.inputs, outputs, f.sdk.serverUnrollScript);
    for (let i = 0; i < built.arkTx.outputsLength; i++)
      if (hex(built.arkTx.getOutput(i).script!) === hex(P2A.script)) built.arkTx.updateOutput(i, {amount: 0n});
    const request = {signedArkTx: psbtString(await f.sdk.identity.sign(built.arkTx)), checkpointTxs: built.checkpoints.map(psbtString)};
    const change=hex(changeScript.pkScript);
    const descriptor=Object.values(f.funding.contracts)[0].descriptor;
    const funding={...f.sdk.fundingFor(149000),contracts:{...f.funding.contracts,
      [change]:{type:"delegate" as const,descriptor,params}}};
    await f.journal.prepareFunding(request,funding);
    await assert.rejects(f.journal.prepareFunding(request,{...funding,contracts:{...f.funding.contracts,
      [change]:{type:"default" as const,descriptor,params}}}),/HD locators differ/);
  } finally { await f.close(); }
});
