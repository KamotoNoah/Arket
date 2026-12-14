import "fake-indexeddb/auto";
import {ProviderConfirmationRequired} from "./types";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateSecretKey } from "nostr-tools/pure";
import { Transaction,serializeExitPackage,buildOffchainTx,P2A,SingleKey,DelegateVtxo,DelegateContractHandler } from "@arkade-os/sdk";
import { offchainFixture, encodePSBT, decodePSBT } from "../../test/offchain-fixture";
import { ownedExit } from "../../test/owned-exit-fixture";
import { escrowExitFixture } from "../../test/escrow-exit-fixture";
import { relayFixture } from "../../test/relay-fixture";
import { FinancialJournal, FundingAdmissionRefused, financialOperations, journaledOffchainProvider, localFinancialReservations, resumeFinancial, validateFunding } from "./financial";
import {reservedInputs} from "./input-exclusions";
import {tradeCryptoFixture} from "../../test/trade-fixture";
import {binding as tradeBinding,details} from "../trade/model";
import {escrowContract} from "./contracts";
import { readExitPackage, savedExitMaterials, verifyExitGraph, saveEscrowExit,type ExitMaterial } from "./exit";
import { RecoveryOutbox } from "./recovery-outbox";
import { RecoveryReplicas, decodeRecovery, recoveryHeads } from "./recovery";
import { acknowledgeRecovery, localRecovery, queueRecovery, recoveryRecord, saveRecovery, recoveryDigest } from "./recovery-store";
import { hex } from "../protocol";

// Exercise the production btcd verifier, not a mock cryptographic verdict.
const runtimeURL=new URL("../../public/wasm_exec.js",import.meta.url).href;
await import(runtimeURL);
const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
const go=new runtime.Go();
const wasm=await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject);
void go.run(wasm.instance);

async function fixture() {
  const binding={...(await escrowExitFixture()).request.binding};
  const sdk=await offchainFixture(operator=>{
    binding.keys={...binding.keys,operator};
    return escrowContract(binding).pkScript;
  },true);
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
  const account=crypto.randomUUID(),key=generateSecretKey(),journal=new FinancialJournal(account,key,replicas);
  const {value,destination}=await ownedExit(sdk),entity=`exit:${value.outpoint}`;
  await verifyExitGraph(value);
  const input=await queueRecovery(account,key,entity,value);
  await replicas.checkpoint(input.event);await acknowledgeRecovery(account,entity,input.event.id);
  const funding={destination,targets:[{vout:0,value:149000,binding}]};
  await journal.prepareFunding(sdk.request,funding);
  const id=sdk.built.arkTx.id;
  const observe=async()=>sdk.finalized.has(id);
  const reconcile=async()=>sdk.pending.get(id);
  const provider=journaledOffchainProvider(sdk.transport,journal,async()=>{},reconcile,observe);
  const submit=()=>provider.submitTx(sdk.request.signedArkTx,sdk.request.checkpointTxs);
  const sign=async()=>Promise.all((await journal.response(id))!.signedCheckpointTxs.map(async encoded=>
    encodePSBT(await sdk.identity.sign(decodePSBT(encoded)))));
  return {sdk,a,b,replicas,account,key,journal,value,entity,input,funding,id,provider,observe,reconcile,submit,sign,
    async close(){replicas.close();await a.close();await b.close();key.fill(0);}};
}

async function takeFixture(market:Awaited<ReturnType<typeof tradeCryptoFixture>>){
  let binding=tradeBinding(market.trade,"taker_bond");
  const sdk=await offchainFixture(operator=>{
    binding={...binding,keys:{...binding.keys,operator}};
    return escrowContract(binding).pkScript;
  },false,false,undefined,true);
  // This fixture spends a single 150,000-sat input. Choose a trade whose
  // buyer deposit matches that output exactly, without change.
  const funding={
    destination:market.buyerMember.address,targets:[{vout:0,value:150000,binding}],
    trade:{member:market.buyerMember,snapshot:{...market.trade,state:"listed" as const,principal_sats:"3000000",fiat_minor:"300000",
      maximum_sats:"3000000",maximum_fiat_minor:"300000",maker_bond_sats:"150000",taker_bond_sats:"150000",maker_fee_sats:"15000",taker_fee_sats:"30000",
      details:JSON.stringify({...details(market.trade),locks:[],operator:binding.keys.operator,makerBondPaired:undefined})},action:"take" as const},
  };
  return {...sdk,funding};
}

test("only the exact publication or take can execute, while unknown saved funding still reserves inputs",async()=>{
  const market=await tradeCryptoFixture("seller"),key=generateSecretKey();
  try{
    const {funding,request,built,root}=await takeFixture(market);
    validateFunding(request,funding);
    const unsupported={...funding,trade:{...funding.trade,action:"lock"}};
    assert.throws(()=>validateFunding(request,unsupported as typeof funding),/signed publication or take/);
    assert.throws(()=>validateFunding(request,{...funding,targets:[...funding.targets,...funding.targets]}),/one bound output/);
    const member={...funding.trade.member,generation:crypto.randomUUID()};
    assert.throws(()=>validateFunding(request,{...funding,trade:{...funding.trade,member}}),/signed publication or take/);
    const previous=crypto.randomUUID();
    await queueRecovery(previous,key,`financial:${built.arkTx.id}:submit`,{stage:"submit",protocol:"arket.market.v1",request,funding:unsupported});
    const reservations=await localFinancialReservations(previous,key);
    assert.deepEqual(reservedInputs(reservations),[{txid:root.id,vout:0}]);
  }finally{market.close();key.fill(0);}
});

test("definitive admission refusal releases only its current inputs after a durable commit",async t=>{
  const market=await tradeCryptoFixture("seller");
  const account=crypto.randomUUID(),key=generateSecretKey();
  try{
    const rejected=await takeFixture(market),lost=await takeFixture(market);
    const journal=new FinancialJournal(account,key,undefined);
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
    const reopened=new FinancialJournal(account,key,undefined,await localFinancialReservations(account,key));
    assert.equal(reservedInputs(reopened.operations.values()).length,2);
    await assert.rejects(submit(reopened),/refused admission/);
    assert.equal((await recoveryRecord(account,row.entity))!.dispatch?.state,"refused");
    const retained=await localFinancialReservations(account,key);
    assert.deepEqual(reservedInputs(retained),[{txid:lost.root.id,vout:0}]);
    assert.equal((await recoveryRecord(account,`financial:${lost.built.arkTx.id}:submit`))!.dispatch?.state,"attempted");
    const restored=new FinancialJournal(account,key,undefined,retained);
    await assert.rejects(submit(restored),/refused before submission/);
    assert.equal(rejected.calls.submit.length,0);
    assert.equal(lost.calls.submit.length,1);
  }finally{market.close();key.fill(0);}
});

test("finalize barrier contains exact signed escrow closure from saved ancestors, without provider graph reads",async t=>{
  const f=await fixture();
  const originalFetch=globalThis.fetch;
  let network=0;
  globalThis.fetch=async()=>{network++;throw new Error("no Ark/Bitcoin graph lookup during dispatch");};
  try {
    const waits:number[]=[];
    const checkpoint=f.journal.checkpoint.bind(f.journal);
    t.mock.method(f.journal,"checkpoint",async(record:Awaited<ReturnType<FinancialJournal["prepare"]>>)=>{
      const start=performance.now();await checkpoint(record);waits.push(performance.now()-start);
    });
    const finalize=f.sdk.transport.finalizeTx;
    t.mock.method(f.sdk.transport,"finalizeTx",async(id:string,cps:string[])=>{
      const record=(await recoveryRecord(f.account,`financial:${id}:finalize`))!;
      assert.equal(record.pending,0);
      assert.ok(f.a.records.has(record.event.id) && f.b.records.has(record.event.id));
      const phase=decodeRecovery(f.key,record.event).payload;
      assert.equal(phase.stage,"finalize");
      await finalize(id,cps);
    });
    const start=performance.now();await f.submit();const cps=await f.sign();
    await f.provider.finalizeTx(f.id,cps);
    const elapsedMs=performance.now()-start;
    const final=await f.journal.saved(f.id,"finalize");assert.equal(final?.stage,"finalize");
    if(final?.stage!=="finalize") throw new Error("missing final");
    assert.deepEqual(final.request.finalCheckpointTxs,cps);
    const [exit]=final.exits!,pkg=readExitPackage(exit);
    assert.equal(pkg.steps.length,3); // original virtual ancestor, checkpoint, Ark
    assert.ok(pkg.steps.every(step=>step.kind==="bump"));
    assert.deepEqual(Object.keys(exit.roots),[f.sdk.anchor!.id]);
    assert.equal(exit.script,hex(escrowContract(f.funding.targets[0].binding).pkScript));
    assert.equal(exit.value,149000);await verifyExitGraph(exit);
    // Replica-only material suffices even before an indexer has this output.
    const heads=recoveryHeads(f.key,[...f.a.records.values()]);
    assert.equal(financialOperations(heads)[0].stages.get("finalize")?.stage,"finalize");
    const exported=savedExitMaterials(heads);assert.equal(exported.length,2);
    await verifyExitGraph(exported.find(value=>value.kind==="escrow")!);
    const independent=await f.replicas.read(f.key);
    assert.ok(independent.has(`financial:${f.id}:finalize`));
    assert.ok(independent.has(`financial:${f.id}:submit`)); // Conflict evidence, without requiring complete financial history.
    assert.equal(savedExitMaterials(independent).length,2);
    const outbox=new RecoveryOutbox(f.account,f.replicas);
    try {
      const binding=f.funding.targets[0].binding;
      await saveEscrowExit(async()=>{throw new Error("must reuse finalize material");},f.account,f.key,
        {txid:f.id,vout:0,value:149000,binding},binding.keys[binding.owner],f.funding.destination,outbox,()=>true);
    } finally {outbox.close();}
    assert.equal(network,0);
    assert.equal(f.a.writes.length,3);assert.equal(f.b.writes.length,3); // input + two barriers
    t.diagnostic(JSON.stringify({fixture:"escrow finalize with saved ancestor closure",samples:1,
      elapsedMs:+elapsedMs.toFixed(2),checkpointWaitsMs:waits.map(ms=>+ms.toFixed(2)),
      criticalPathPublications:4,criticalPathExactReadbacks:4,bitcoinRequests:network,indexerGraphRequests:0,liveNetwork:false}));
  } finally {globalThis.fetch=originalFetch;await f.close();}
});

test("missing saved ancestors and altered escrow policy/trade/generation block finalization",async()=>{
  const f=await fixture();
  try {
    const empty=new FinancialJournal(crypto.randomUUID(),f.key,f.replicas);
    await assert.rejects(empty.prepareFunding(f.sdk.request,f.funding),/coverage is missing/);
    assert.equal(f.sdk.calls.submit.length,0);
    const target=f.funding.targets[0];
    for(const binding of [{...target.binding,delaySeconds:4096},{...target.binding,tradeID:crypto.randomUUID()},
      {...target.binding,generation:crypto.randomUUID()}])
      await assert.rejects(f.journal.prepareFunding(f.sdk.request,{...f.funding,targets:[{...target,binding}]}));
    await f.submit();const cps=await f.sign();
    // A signed but incomplete local fixture record must never make it into a
    // finalize barrier. Real initial capture/audit also rejects this package.
    const incomplete={...f.value,roots:{}};
    const {recoveryEvent}=await import("./recovery");
    const event=recoveryEvent(f.key,{domain:"arket.recovery.v2",network:"mutinynet",entity:f.entity,revision:1,parent:null,payload:incomplete});
    await saveRecovery(f.account,{entity:f.entity,event,digest:recoveryDigest(incomplete),pending:0});
    await assert.rejects(f.provider.finalizeTx(f.id,cps),/missing signed ancestors/);
    assert.equal(f.sdk.calls.finalize.length,0);
    await saveRecovery(f.account,{...f.input,pending:0});
    await f.provider.finalizeTx(f.id,cps);
    const heads=recoveryHeads(f.key,(await localRecovery(f.account)).map(record=>record.event));
    const final=heads.get(`financial:${f.id}:finalize`)!.record.payload;
    const exits=final.exits as {escrow:{generation:string}}[];
    exits[0].escrow.generation=crypto.randomUUID();
    assert.throws(()=>financialOperations(heads),/funding generation differ/);
    exits[0].escrow.generation=target.binding.generation;
    const exit=(final.exits as ExitMaterial[])[0],pkg=readExitPackage(exit);
    const checkpoint=decodePSBT(cps[0]);
    const step=pkg.steps.find(step=>step.kind==="bump"&&step.parentTxid===checkpoint.id);
    assert.ok(step?.kind==="bump");
    const parent=Transaction.fromRaw(Uint8Array.from(Buffer.from(step.parentHex,"hex")));
    const witness=parent.getInput(0).finalScriptWitness!.map(item=>item.slice());
    witness.find(item=>item.length===64||item.length===65)![0]^=1;
    parent.updateInput(0,{finalScriptWitness:witness},true);
    assert.equal(parent.id,step.parentTxid); // Txid alone omits this changed signature.
    step.parentHex=parent.hex;exit.package=serializeExitPackage(pkg);
    assert.throws(()=>financialOperations(heads),/exact signed final checkpoints/);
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

test("either replica's failed acknowledgement/readback blocks finalize; audit and retry keep exact saved bytes",async()=>{
  for(const replica of ["a","b"] as const) for(const failure of ["rejectWrites","hideRecords"] as const) {
    const f=await fixture();
    try {
      await f.submit();const cps=await f.sign();f[replica][failure]=true;
      await assert.rejects(f.provider.finalizeTx(f.id,cps));
      assert.equal(f.sdk.calls.finalize.length,0);
      const before=(await recoveryRecord(f.account,`financial:${f.id}:finalize`))!;
      assert.equal(before.dispatch?.state,"prepared");
      f[replica][failure]=false;
      const heads=await f.replicas.restore(f.key,(await localRecovery(f.account)).map(record=>record.event),async heads=>{
        financialOperations(heads);for(const value of savedExitMaterials(heads)) await verifyExitGraph(value);
      });
      for(const [entity,{record,event}] of heads)
        await saveRecovery(f.account,{entity,event,digest:recoveryDigest(record.payload),pending:0});
      await f.provider.finalizeTx(f.id,cps);
      const after=(await recoveryRecord(f.account,before.entity))!;
      assert.equal(after.event.id,before.event.id);assert.equal(after.event.content,before.event.content);
      assert.deepEqual(f.sdk.calls.finalize,[{arkTxid:f.id,finalCheckpointTxs:cps}]);
    } finally {await f.close();}
  }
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
    await assert.rejects(resumeFinancial(f.journal,provider,f.id,hex(f.sdk.operatorKey),sign),/lost finalize/);
    assert.equal(signs,1);
    const saved=(await recoveryRecord(f.account,`financial:${f.id}:finalize`))!;
    // Phrase-only restore: no invented prepared/acknowledged dispatch evidence.
    const account=crypto.randomUUID();
    const heads=recoveryHeads(f.key,[...f.a.records.values()]);
    for(const [entity,{event,record}] of heads)
      await saveRecovery(account,{entity,event,digest:recoveryDigest(record.payload),pending:0});
    const restored=new FinancialJournal(account,f.key,f.replicas,financialOperations(heads));
    const retry=journaledOffchainProvider(f.sdk.transport,restored,async()=>{},f.reconcile,f.observe);
    await resumeFinancial(restored,retry,f.id,hex(f.sdk.operatorKey),async()=>{throw new Error("must not sign again");});
    assert.equal(f.sdk.calls.submit.length,1);assert.equal(f.sdk.calls.finalize.length,1);
    assert.equal((await recoveryRecord(account,saved.entity))!.event.id,saved.event.id);
    assert.equal((await restored.saved(f.id,"observed"))?.stage,"observed");
  } finally {await f.close();}
});

test("SDK residual anchor value is not implicit marketplace fee consent", async () => {
  const f = await fixture();
  try {
    const built = buildOffchainTx(f.sdk.inputs, f.sdk.outputs, f.sdk.serverUnrollScript);
    const request = {signedArkTx:encodePSBT(await f.sdk.identity.sign(built.arkTx)),checkpointTxs:built.checkpoints.map(encodePSBT)};
    await assert.rejects(f.journal.prepareFunding(request, f.funding), /unbound output/);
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
      {script: escrowContract(f.funding.targets[0].binding).pkScript, amount: 149_850n},
      {script: Uint8Array.from(parked.match(/../g)!, b => parseInt(b, 16)), amount: 150n},
    ];
    const built = buildOffchainTx(f.sdk.inputs, outputs, f.sdk.serverUnrollScript);
    for (let i = 0; i < built.arkTx.outputsLength; i++)
      if (hex(built.arkTx.getOutput(i).script!) === hex(P2A.script)) built.arkTx.updateOutput(i, {amount: 0n});
    const request = {signedArkTx: encodePSBT(await f.sdk.identity.sign(built.arkTx)), checkpointTxs: built.checkpoints.map(encodePSBT)};
    const funding = {...f.funding, targets: [{vout: 0, value: 149_850, binding: f.funding.targets[0].binding}], subdust: [{vout: 1, script: parked, value: 150}]};
    // Exact binding: accepted, dispatched and finalized like any funding.
    await f.journal.prepareFunding(request, funding);
    const provider=journaledOffchainProvider(f.sdk.transport,f.journal,async()=>{},f.reconcile,async()=>f.sdk.finalized.has(pendingId));
    let pendingId="";
    const submitted = await provider.submitTx(request.signedArkTx, request.checkpointTxs);
    pendingId=submitted.arkTxid;
    const cps = await Promise.all((await f.journal.response(submitted.arkTxid))!.signedCheckpointTxs.map(async encoded =>
      encodePSBT(await f.sdk.identity.sign(decodePSBT(encoded)))));
    await provider.finalizeTx(submitted.arkTxid, cps);
    const final = await f.journal.saved(submitted.arkTxid, "finalize");
    if (final?.stage !== "finalize") throw new Error("missing final");
    // Parked change needs no exit package: only the escrow target is exitable.
    assert.equal(final.exits!.length, 1);
    assert.equal(final.exits![0].kind, "escrow");
    // A different script or amount is not the wallet's parked change.
    await assert.rejects(f.journal.prepareFunding(request, {...funding, subdust: [{vout: 1, script: "6a20" + "ab".repeat(32), value: 150}]}), /subdust change differs|unbound output/);
    await assert.rejects(f.journal.prepareFunding(request, {...funding, subdust: [{vout: 1, script: parked, value: 149}]}), /subdust change differs/);
    // Parked change must stay genuinely sub-dust and distinct.
    await assert.rejects(f.journal.prepareFunding(request, {...funding, subdust: [{vout: 1, script: parked, value: 500}]}), /change binding/);
    await assert.rejects(f.journal.prepareFunding(request, {...funding, subdust: [{vout: 0, script: parked, value: 150}]}), /change binding/);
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
    const params = (DelegateContractHandler as {serializeParams(params: typeof changeScript.options): Record<string, string>}).serializeParams(changeScript.options);
    const outputs = [
      {script: escrowContract(f.funding.targets[0].binding).pkScript, amount: 149_000n},
      {script: changeScript.pkScript, amount: 1_000n},
    ];
    const built = buildOffchainTx(f.sdk.inputs, outputs, f.sdk.serverUnrollScript);
    for (let i = 0; i < built.arkTx.outputsLength; i++)
      if (hex(built.arkTx.getOutput(i).script!) === hex(P2A.script)) built.arkTx.updateOutput(i, {amount: 0n});
    const request = {signedArkTx: encodePSBT(await f.sdk.identity.sign(built.arkTx)), checkpointTxs: built.checkpoints.map(encodePSBT)};
    const funding = {...f.funding,
      targets: [{vout: 0, value: 149_000, binding: f.funding.targets[0].binding}],
      owned: [1],
      contracts: [{vout: 1, type: "delegate" as const, descriptor: "delegate-descriptor", params}]};
    await f.journal.prepareFunding(request, funding);
    // A default handler must not validate a delegate change script, and the
    // recorded script must match the transaction exactly.
    await assert.rejects(f.journal.prepareFunding(request, {...funding,
      contracts: [{vout: 1, type: "default" as const, descriptor: "default-descriptor", params}]}), /HD locators differ/);
  } finally { await f.close(); }
});
