import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateSecretKey } from "nostr-tools/pure";
import { Proof, P2A, Transaction, signAndSubmitOffchainTx, type VirtualCoin } from "@arkade-os/sdk";
import { hex, toBase64 } from "../protocol";
import {timings} from "./timings";
import { relayFixture } from "../../test/relay-fixture";
import { earlyCancelFixture } from "../../test/early-cancel-fixture";
import { sellerPairingFixture } from "../../test/seller-pairing-fixture";
import { takeFundingFixture, paidTradeFixture, preparedPayoutFixture, preparedRenewedReleaseFixture, renewalConsent, renewEscrowFixture, reportPaymentFixture, ruleFixture, tradeCryptoFixture } from "../../test/trade-fixture";
import { checkpointTrade, details, earlyReturnTrade, payoutTemplate, releaseApproval, renewedReleaseDigest, settlementPlan } from "../trade/model";
import { contributionRoles } from "../trade/terms";
import { prepareBuyerApproval, preparePeerPayout, signDisputeRefresh, signPayout } from "./trade";
import {
  FinancialJournal,
  finalRecord,
  financialOperations,
  localFinancialReservations,
  journaledOffchainProvider,
  finalizationObserved,
  resumeFinancial,
  type FinancialOperation,
  type SubmitRecord,
} from "./financial";
import {financialPSBT, psbtString, withholdCheckpoints, type PendingTx} from "./psbt";
import { RecoveryOutbox } from "./recovery-outbox";
import { recoveryDigest, decodeRecovery, RecoveryReplicas, recoveryBundle } from "./recovery";
import { FinancialPending, ProviderConfirmationRequired } from "./types";
import { localRecovery, recoveryRecord, saveRecovery,recordedTimings,measured,watchRecoveryRecords,retainRecoveryReplica } from "./recovery-store";

test("pairing receipts verify every operator signature and exact output without requesting virtual transactions",async t=>{
  const f=await sellerPairingFixture();
  t.after(()=>f.close());
  const {seller,sellerMember:member,pairingConsent,operation:id,released}=f;
  const journal=new FinancialJournal(seller.accountID,seller.recovery);
  const snapshot=checkpointTrade(settlementPlan(f.trade,{outcome:"pairing",pairingConsent}));
  const request=withholdCheckpoints(released);
  await journal.preparePayment(request,{destination:member.address,member,snapshot,
    pendingProof:released.pendingProof,checkpointTxs:released.checkpointTxs},()=>{},"observation");
  const operator=hex(await f.operator.xOnlyPublicKey());
  const ark=await f.operator.sign(financialPSBT(request.signedArkTx));
  const proof=new Uint8Array(128*ark.inputsLength);
  for(let i=0;i<ark.inputsLength;i++){
    const cp=await f.operator.sign(financialPSBT(request.checkpointTxs[i]));
    proof.set(ark.getInput(i).tapScriptSig!.find(([key])=>hex(key.pubKey)===operator)![1],128*i);
    proof.set(cp.getInput(0).tapScriptSig![0][1],128*i+64);
  }
  const coins=Array.from({length:ark.outputsLength-1},(_,vout)=>{
    const output=ark.getOutput(vout);
    return {txid:id,vout,value:Number(output.amount),script:hex(output.script!)} as VirtualCoin;
  });
  let reads=0;
  const recover=(encoded:string)=>journal.recoverPairing(id,member,pairingConsent,{
    async getVirtualTxs():Promise<never>{assert.fail("a supplied receipt must never fall back to the indexer");},
    async getVtxos(){reads++;return {vtxos:coins};},
  },operator,()=>{},encoded);
  const encoded=toBase64(proof);
  for(const invalid of ["",encoded.slice(4),encoded+"AAAA","!"+encoded.slice(1)])
    await assert.rejects(recover(invalid),/Ark signatures/);
  for(const offset of [0,64,proof.length-1]){
    const corrupt=proof.slice();
    corrupt[offset]^=1;
    await assert.rejects(recover(toBase64(corrupt)),/signature/i);
  }
  assert.equal(reads,0);
  coins[0].value++;
  await assert.rejects(recover(encoded),/observation differs/);
  assert.equal(await journal.saved(id,"finalize"),undefined);
  coins[0].value--;
  await recover(encoded);
  assert.equal(reads,2);
  assert.equal(journal.operations.get(id)?.status,"observed");
});

test("unlock authenticates reservations and terminal receipts; unrelated and completed history stays lazy",async t=>{
  const f=await fixture();
  try{
    const provider=journaledOffchainProvider(f.sdk.transport,f.journal,async()=>{},f.reconcile,f.observe);
    const response=await f.submit(provider);
    assert.equal((await localFinancialReservations(f.account,f.key))[0].status,"uncertain");
    await provider.finalizeTx(f.id,await f.finalCheckpoints(response));
    const final=(await recoveryRecord(f.account,`financial:${f.id}:finalize`))!;
    // Large unrelated packages must not be cloned or decrypted on unlock.
    for(let i=0;i<100;i++)await saveRecovery(f.account,{...final,entity:`exit:history-${i}`,
      event:{...final.event,content:"x".repeat(65536)}});
    const baseline=await localRecovery(f.account);
    let rows=0,bytes=0,fullReads=0;
    const get=IDBObjectStore.prototype.get,getAll=IDBObjectStore.prototype.getAll;
    const note=(request:IDBRequest)=>{
      request.addEventListener("success",()=>{
        const found=request.result===undefined?[]:Array.isArray(request.result)?request.result:[request.result];
        rows+=found.length;bytes+=JSON.stringify(found).length;
      });return request;
    };
    t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,...args:Parameters<typeof get>){return note(get.apply(this,args));});
    t.mock.method(IDBObjectStore.prototype,"getAll",function(this:IDBObjectStore,...args:Parameters<typeof getAll>){fullReads++;return note(getAll.apply(this,args));});
    const started=performance.now();
    assert.deepEqual(await localFinancialReservations(f.account,f.key),[]);
    const elapsedMs=performance.now()-started;
    assert.equal(rows,1);assert.equal(fullReads,0);
    console.info(JSON.stringify({fixture:"local unlock with completed operation and 100 unrelated 64KiB packages",samples:1,
      baselinePayloadRows:baseline.length,baselineBytes:JSON.stringify(baseline).length,unlockPayloadRows:rows,unlockBytes:bytes,elapsedMs,
      note:"key enumeration is retained; no live latency or peak-memory claim"}));
    t.mock.restoreAll();
    // Old history is validated when requested. Forged terminal receipts must
    // still fail closed before any ordinary input selection.
    const corrupt={...final,event:{...final.event,content:"fixture corrupt historical ciphertext"}};
    await saveRecovery(f.account,corrupt);
    await saveRecovery(f.account,{...corrupt,entity:"exit:unrelated"});
    assert.deepEqual(await localFinancialReservations(f.account,f.key),[]);
    const opened=new FinancialJournal(f.account,f.key,[]);
    await assert.rejects(opened.loadHistory(()=>true),/signature|decrypt|invalid/i);
    const observed=(await recoveryRecord(f.account,`financial:${f.id}:observed`))!;
    await saveRecovery(f.account,{...observed,event:{...observed.event,content:"invalid terminal"}});
    await assert.rejects(localFinancialReservations(f.account,f.key),/signature|invalid/i);
  }finally{await f.close();}
});

async function fixture({delegated=false,prepare=true,fundingIndex}:{
  delegated?:boolean;prepare?:boolean;fundingIndex?:ConstructorParameters<typeof FinancialJournal>[5];
}={}) {
  const a = await relayFixture();
  const b = await relayFixture();
  const key = generateSecretKey();
  const replicas = new RecoveryReplicas([a.url, b.url],key);
  const account = crypto.randomUUID();
  const journal = new FinancialJournal(account,key,[],undefined,undefined,fundingIndex);
  const outbox = new RecoveryOutbox(account, replicas, () => { void journal.replicationChanged(); });
  const sdk = await takeFundingFixture({delegated});
  const value=sdk.submit;
  if(prepare)await journal.prepareFunding(sdk.request,sdk.funding);
  const id = sdk.built.arkTx.id;
  const reconcile = async (id: string) => {
    const message = { type: "get-pending-tx" as const, expire_at: Math.floor(Date.now() / 1000) + 60 };
    const intent = Proof.create(message, sdk.inputs.map(input => ({
      ...input, status: { confirmed: true, isLeaf: true },
      proofTapLeafScript: input.tapLeafScript, forfeitTapLeafScript: input.tapLeafScript,
    })), []);
    const proof = await sdk.identity.sign(intent);
    return (await sdk.transport.getPendingTxs({ proof: psbtString(proof), message }))
      .find(tx => tx.arkTxid === id);
  };
  const coins: VirtualCoin[] = Array.from({ length: sdk.built.arkTx.outputsLength }, (_, vout) => {
    const out = sdk.built.arkTx.getOutput(vout);
    return { txid: id, vout, value: Number(out.amount), script: hex(out.script!),
      status: { confirmed: false }, createdAt: new Date(), isUnrolled: false,
      isPreconfirmed: true };
  }).filter(coin => coin.script !== hex(P2A.script));
  const observations = { count: 0, available: true, coins };
  const indexer = { async getVtxos(options: unknown) {
    observations.count++;
    assert.deepEqual(options, { outpoints: coins.map(({ txid, vout }) => ({ txid, vout })) });
    return { vtxos: sdk.finalized.has(id) && observations.available ? observations.coins : [] };
  } };
  const observe = (request: typeof sdk.request, response: PendingTx, _saved?:SubmitRecord,retain?:()=>Promise<void>) =>
    finalizationObserved(indexer, request, response, hex(sdk.operatorKey),retain);
  const audit = async (target = account) => {
    // Only replicated events are visible on another device.
    if(target!==account)await outbox.flush();
    const heads = await replicas.restore((await localRecovery(target)).map(record => record.event), financialOperations);
    for (const [entity, { event, record }] of heads)
      await saveRecovery(target, { entity, event, digest: recoveryDigest(record.payload), pending: 0 });
    return financialOperations(heads);
  };
  const finalCheckpoints = (response: Awaited<ReturnType<typeof sdk.transport.submitTx>>) =>
    Promise.all(response.signedCheckpointTxs.map(async cp =>
      psbtString(await sdk.identity.sign(financialPSBT(cp)))));
  const submit = (provider: ReturnType<typeof journaledOffchainProvider>) =>
    provider.submitTx(sdk.request.signedArkTx, sdk.request.checkpointTxs);
  const send = (provider:ReturnType<typeof journaledOffchainProvider>,oneShot=false) => signAndSubmitOffchainTx({
    ...sdk,verifyServerSignatures:{serverPubkey:sdk.operatorKey},oneShot,
    provider:{...provider,async submitTx(signedArkTx,checkpointTxs){
      await journal.prepareFunding({signedArkTx,checkpointTxs},sdk.funding);
      return provider.submitTx(signedArkTx,checkpointTxs);
    }},
  });
  return { a, b, replicas, key, account, journal, sdk, id, reconcile, observe, send, value,
    indexer, observations, audit, finalCheckpoints, submit, outbox,
    async close() { outbox.close(); replicas.close(); key.fill(0); await a.close(); await b.close(); },
  };
}

for(const mode of ["ready","coalesced hints","relay unavailable","writer changed during authorization","reconnect during authorization","reconnect at transport","session replaced","changed bytes","altered saved event","changed outcome","lost reply","phrase restore"] as const)
test(`finalize requires a fresh exact durable preparation and authority: ${mode}`,async()=>{
 const f=await fixture();let ready=false,scope="writer:1",lose=mode==="lost reply",invalidateTransport=mode==="reconnect at transport";
 const authorize=async(_id:string,phase:string)=>{if(phase==="finalize"&&!ready)throw new Error("Exact preparation has not committed.");};
 const transport=(journal:FinancialJournal)=>({...f.sdk.transport,async finalizeTx(id:string,cps:string[]){
  if(invalidateTransport){invalidateTransport=false;f.journal.invalidateFinalize();}
  journal.checkFinalize(id);await f.sdk.transport.finalizeTx(id,cps);
  if(lose){lose=false;throw new Error("fixture lost finalize reply");}
 }});
 const provider=(journal=f.journal,recover=false)=>journaledOffchainProvider(transport(journal),journal,authorize,f.reconcile,f.observe,recover?transport(journal):undefined,()=>scope);
 try{
  const p=provider(),response=await f.submit(p),cps=await f.finalCheckpoints(response);
  if(mode==="relay unavailable")f.b.rejectWrites=true;
  await assert.rejects(p.finalizeTx(f.id,cps),/preparation has not committed/);
  assert.equal(f.sdk.calls.finalize.length,0);
  assert.equal(await f.journal.run(async()=>"responsive"),"responsive");
  const final=(await recoveryRecord(f.account,`financial:${f.id}:finalize`))!,exact=JSON.stringify(final.event);
  let next=p;
  if(mode==="session replaced")next=provider(new FinancialJournal(f.account,f.key,await f.audit()));
  if(mode==="phrase restore"){
   const account=crypto.randomUUID(),recovered=await f.audit(account);
   assert.equal((await recoveryRecord(account,final.entity))?.dispatch,undefined);
   next=provider(new FinancialJournal(account,f.key,recovered),true);
  }
  if(mode==="changed bytes")await assert.rejects(p.finalizeTx(f.id,[cps[0]+"changed"]));
  if(mode==="altered saved event"){
   await saveRecovery(f.account,{...final,event:{...final.event,content:"altered fixture ciphertext"}});
   await assert.rejects(p.finalizeTx(f.id,cps));assert.equal(f.sdk.calls.finalize.length,0);
   await saveRecovery(f.account,final);
  }
  ready=true;
  if(mode==="changed outcome"||mode==="writer changed during authorization"||mode==="reconnect during authorization"){
   const changed=journaledOffchainProvider(transport(f.journal),f.journal,async()=>{
    if(mode==="changed outcome")throw new Error("Financial payout authority changed");
    if(mode==="writer changed during authorization")scope="writer:2";else f.journal.invalidateFinalize();
   },f.reconcile,f.observe,undefined,()=>scope);
   await assert.rejects(changed.finalizeTx(f.id,cps),/authority changed/);assert.equal(f.sdk.calls.finalize.length,0);
  }
  if(mode==="reconnect at transport"){
   await assert.rejects(next.finalizeTx(f.id,cps),/authority changed/);assert.equal(f.sdk.calls.finalize.length,0);next=provider(f.journal,true);
   f.journal.beginFinalize();
   assert.throws(()=>f.journal.checkFinalize(f.id),/current operation/);
   invalidateTransport=true;
   await assert.rejects(next.finalizeTx(f.id,cps),/authority changed/);
   assert.equal(f.sdk.calls.finalize.length,0,"a recovery transmission may be the first disclosure");
  }
  if(mode==="lost reply"){
   await assert.rejects(next.finalizeTx(f.id,cps),/lost finalize reply/);await f.journal.reconcile(f.observe);
  }else await Promise.all(Array.from({length:mode==="coalesced hints"?12:1},()=>next.finalizeTx(f.id,cps)));
  assert.equal(f.sdk.calls.finalize.length,1);assert.equal(JSON.stringify((await recoveryRecord(f.account,final.entity))!.event),exact);
 }finally{await f.close();}
});

test("archive, local reopen and dispatch reject unscoped or ambiguous trade submissions",async()=>{
  const f=await fixture({prepare:false});
  try{
    const provider=journaledOffchainProvider(f.sdk.transport,f.journal,async()=>{},f.reconcile,f.observe);
    const entity=`financial:${f.id}:submit`;
    for(const payload of [
      {stage:"submit",request:f.sdk.request,funding:f.sdk.funding},
      {stage:"submit",protocol:"arket.market.v1",request:f.sdk.request},
      {...f.value,payment:{}},
      {...f.value,funding:{contracts:f.sdk.funding.contracts}},
    ]){
      const record={domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload} as const;
      const bundle=recoveryBundle(f.key,record);
      assert.throws(()=>financialOperations(new Map([[entity,{...bundle,record}]])),/protocol|trade approval|trade terms/);
      await saveRecovery(f.account,{entity,...bundle,digest:recoveryDigest(payload),pending:1,dispatch:{state:"prepared"}});
      await assert.rejects(f.submit(provider),/protocol|trade approval|trade terms/);
      await assert.rejects(localFinancialReservations(f.account,f.key),/protocol|trade approval|trade terms/);
    }
    assert.equal(f.sdk.calls.submit.length,0);
    assert.equal(f.sdk.calls.pending,0);
  }finally{await f.close();}
});

test("a transaction without saved trade terms cannot create its own authority",async()=>{
  const f=await fixture({prepare:false});
  try{
    const provider=journaledOffchainProvider(f.sdk.transport,f.journal,async()=>{},f.reconcile,f.observe);
    await assert.rejects(f.submit(provider),/saved trade/);
    assert.equal(f.sdk.calls.submit.length,0);
    assert.equal(f.sdk.calls.pending,0);
    assert.equal((await localRecovery(f.account)).length,0);
  }finally{await f.close();}
});

for (const delegated of [false,true]) test(`SDK trade funding commits two local phases and observes completion without waiting on the relays (${delegated?"delegated":"default"})`,async()=>{
  const f = await fixture({delegated,prepare:false});
  try {
    const authorized:string[]=[];
    const provider = journaledOffchainProvider({...f.sdk.transport,
      get submitIndex():never{return assert.fail("A successful submission needs no index lookup.");},
    }, f.journal, async (id, stage) => {
      const local = await recoveryRecord(f.account, `financial:${id}:${stage}`);
      assert.equal(local?.pending,1);
      assert.equal(local?.dispatch?.state,"prepared");
      assert.equal(local?.background,1);
      assert.equal(f.a.writes.length+f.b.writes.length,0);
      authorized.push(stage);
    }, f.reconcile, f.observe,undefined,()=>"writer");
    const id=await f.send(provider);
    assert.deepEqual(authorized,["submit","finalize"]);
    assert.equal(f.sdk.calls.pending, 0);
    assert.equal(f.sdk.calls.submit.length, 1);
    assert.equal(f.sdk.calls.finalize.length, 1);
    assert.equal(f.a.writes.length+f.b.writes.length,0);
    await f.outbox.flush();
    assert.equal(f.a.writes.length, 3);
    assert.equal(f.b.writes.length, 3);
    const [restored] = await f.audit();
    assert.equal(restored.id, id);
    assert.equal(restored.status, "observed");
    assert.equal(restored.exitTargets.length, f.sdk.built.arkTx.outputsLength);
    assert.ok(!JSON.stringify([...f.a.records.values()]).includes(f.sdk.request.signedArkTx));
  } finally { await f.close(); }
});

for(const index of ["ready","delayed","offline","hint during stale read"] as const)test(`one-shot funding requires exact outputs and never redispatches after restore (index: ${index})`,async t=>{
  const f=await fixture({prepare:false});
  try{
    const {sdk,journal,id}=f;
    const guard=t.mock.fn(()=>{});
    const provider=journaledOffchainProvider({
      async submitTx(tx,cps){
        const reply=await sdk.transport.submitTx(tx,cps);
        sdk.finalized.add(id);
        sdk.pending.delete(id);
        reply.signedCheckpointTxs.reverse();
        return reply;
      },
      async finalizeTx(){assert.fail("One-shot must not send a second request");},
    },journal,async(_,stage)=>{assert.equal(stage,"submit");},f.reconcile,async(...args)=>{
      const observed=await f.observe(...args);
      if(index==="hint during stale read"){
        f.observations.available=true;
        await journal.reconcile(f.observe);
        assert.equal(await journal.observe(id,f.observe,guard),false);
        assert.equal(guard.mock.callCount(),0);
        assert.equal(journal.operations.get(id)?.status,"uncertain");
      }
      return observed;
    });
    if(index!=="ready"){
      f.observations.available=false;
      if(index==="offline")t.mock.method(f.indexer,"getVtxos",async()=>{throw new Error("index disconnected");},{times:1});
      await assert.rejects(f.send(provider,true),index==="offline"?/index disconnected/:ProviderConfirmationRequired);
      if(index==="hint during stale read"){
        // Join the deferred pass. Only the original hint can prove the outputs.
        await journal.reconcile(async()=>false);
        assert.ok(guard.mock.callCount()>0,"the deferred observation keeps its own authority check");
        assert.equal(f.observations.count,2);
        assert.equal(journal.operations.get(id)?.status,"observed");
      }else{
        assert.equal(journal.operations.get(id)?.status,"uncertain");
        f.observations.available=true;
        await journal.reconcile(f.observe);
      }
      assert.equal((await journal.saved(id,"finalize"))?.stage,"finalize");
      assert.equal((await recoveryRecord(f.account,`financial:${id}:finalize`))?.dispatch,undefined);
    }else await f.send(provider,true);
    assert.equal(journal.operations.get(id)?.status,"observed");
    await resumeFinancial(await journal.phase(id,"submit"),provider,hex(sdk.operatorKey),async()=>assert.fail("No new signature"));
    assert.equal(sdk.calls.submit.length,1);
    assert.equal(sdk.calls.pending,0);
    assert.equal((await f.audit(crypto.randomUUID()))[0].status,"observed");
  }finally{await f.close();}
});

test("a balance hint after the one-shot receipt cannot race the deposit observation commit",async t=>{
  const f=await fixture({prepare:false});
  t.after(()=>f.close());
  const {sdk,journal,id}=f,phase=journal.phase.bind(journal);
  let hinted=false;
  t.mock.method(journal,"phase",async(...args:Parameters<typeof phase>)=>{
    const loaded=await phase(...args);
    if(!hinted&&args[1]==="observed"&&journal.operations.get(id)?.stages.has("finalize")){
      // The exact output check passed. Deliver the wallet snapshot after
      // reading an empty phase, before the foreground writer commits it.
      hinted=true;
      assert.equal(loaded.record,undefined);
      await journal.reconcile(f.observe);
    }
    return loaded;
  });
  const provider=journaledOffchainProvider({
    async submitTx(tx,cps){
      const reply=await sdk.transport.submitTx(tx,cps);
      sdk.finalized.add(id);
      sdk.pending.delete(id);
      return reply;
    },
    async finalizeTx(){assert.fail("One-shot must not send a second request");},
  },journal,async()=>{},f.reconcile,f.observe);
  await f.send(provider,true);
  assert.ok(hinted);
  assert.equal(f.observations.count,1);
  assert.equal(sdk.calls.submit.length,1);
  assert.equal(journal.operations.get(id)?.status,"observed");
  assert.equal((await journal.saved(id,"observed"))?.stage,"observed");
});

test("a late index hint settles a lost one-shot reply in the same wallet session without redispatch",async t=>{
  let reads=0,active="",available=false,reply!:PendingTx;
  const reader={async getVirtualTxs(){
    reads++;
    return {txs:available?[reply.finalArkTx,...reply.signedCheckpointTxs]:[]};
  }};
  const f=await fixture({prepare:false,fundingIndex:()=>({reader,active})});
  t.after(()=>f.close());
  const {sdk,id,journal}=f;
  active=hex(sdk.operatorKey);
  const provider=journaledOffchainProvider({
    submitIndex:{reader,active},
    async submitTx(tx,cps){
      reply=await sdk.transport.submitTx(tx,cps);
      sdk.pending.delete(id);
      sdk.finalized.add(id);
      await journal.reconcile(f.observe);
      assert.equal(reads,0,"hints cannot race a live submit");
      throw new ProviderConfirmationRequired();
    },
    async finalizeTx(){assert.fail("No finalization");},
  },journal,async()=>{},f.reconcile,f.observe,undefined,()=>"writer");
  await assert.rejects(f.send(provider,true),ProviderConfirmationRequired);
  assert.equal(reads,1);
  assert.equal(journal.operations.get(id)?.status,"uncertain");
  assert.equal(await journal.saved(id,"finalize"),undefined);
  available=true;
  await journal.reconcile(f.observe);
  assert.equal(journal.operations.get(id)?.status,"observed");
  assert.equal(reads,2);
  assert.equal(sdk.calls.submit.length,1);
  assert.equal(sdk.calls.pending,1);
});

test("a wallet closed before the one-shot reply recovers signed funding by exact observation alone",async t=>{
  const f=await fixture({prepare:false});
  t.after(()=>f.close());
  const {sdk,id,journal}=f;
  let reply!:PendingTx;
  const provider=journaledOffchainProvider({
    async submitTx(tx,cps){
      reply=await sdk.transport.submitTx(tx,cps);
      sdk.pending.delete(id);
      throw new Error("closed before reply");
    },
    async finalizeTx(){assert.fail("No finalization");},
  },journal,async()=>{},f.reconcile,f.observe);
  await assert.rejects(f.send(provider,true),/closed before reply/);
  const reader={async getVirtualTxs(){return {txs:[reply.finalArkTx,...reply.signedCheckpointTxs].reverse()};}};
  const reopened=new FinancialJournal(f.account,f.key,await f.audit(),undefined,undefined,
    ()=>({reader,active:hex(sdk.operatorKey)}));
  await reopened.reconcile(f.observe);
  assert.equal(await reopened.saved(id,"finalize"),undefined,"signatures alone cannot settle an ambiguous attempt");
  sdk.finalized.add(id);
  await reopened.reconcile(f.observe);
  assert.equal(reopened.operations.get(id)?.status,"observed");
  assert.equal((await f.audit())[0].status,"observed");
  assert.equal(sdk.calls.submit.length,1);
  assert.equal(sdk.calls.pending,0);
});

for(const fault of ["signature","prevout"] as const)test(`one-shot funding rejects a bad ${fault} without poisoning exact recovery`,async t=>{
  const f=await fixture({prepare:false});
  t.after(()=>f.close());
  const {sdk,journal,id}=f;
  let accepted!:PendingTx;
  const provider=journaledOffchainProvider({
    async submitTx(tx,cps){
      accepted=await sdk.transport.submitTx(tx,cps);
      sdk.finalized.add(id);
      sdk.pending.delete(id);
      if(fault==="signature")return {...accepted,signedCheckpointTxs:cps};
      const altered=financialPSBT(accepted.finalArkTx);
      const prevout=altered.getInput(0).witnessUtxo!;
      altered.updateInput(0,{witnessUtxo:{...prevout,amount:prevout.amount+1n}},true);
      return {...accepted,finalArkTx:psbtString(altered)};
    },
    async finalizeTx(){assert.fail("Unexpected finalization");},
    submitIndex:{active:hex(sdk.operatorKey),reader:{
      async getVirtualTxs(){return {txs:[accepted.finalArkTx,...accepted.signedCheckpointTxs].reverse()};},
    }},
  },journal,async()=>{},f.reconcile,f.observe,undefined,()=>"writer");
  await assert.rejects(f.send(provider,true),fault==="signature"?/signature|signer/i:/approved input/);
  assert.equal(f.observations.count,0);
  assert.equal(await journal.response(id),undefined);
  assert.equal(await journal.saved(id,"finalize"),undefined);
  await resumeFinancial(await journal.phase(id,"submit"),provider,hex(sdk.operatorKey),async()=>assert.fail("Unexpected signature"));
  assert.equal(journal.operations.get(id)?.status,"observed");
  assert.equal(sdk.calls.submit.length,1);
});

for (const delegated of [false,true]) test(`exact saved submit resumes through public SDK signing after a lost response and phrase restore (${delegated ? "delegated" : "ordinary"} input)`, async () => {
  const f=await fixture({delegated});
  try {
    const interrupted={...f.sdk.transport,async submitTx(tx:string,cps:string[]) {
      await f.sdk.transport.submitTx(tx,cps);throw new Error("fixture lost submit response");
    }};
    const first=journaledOffchainProvider(interrupted,f.journal,async()=>{},f.reconcile,f.observe);
    await assert.rejects(f.submit(first),/lost submit/);
    const account=crypto.randomUUID();const restored=await f.audit(account);
    const journal=new FinancialJournal(account,f.key,restored);
    const provider=journaledOffchainProvider(f.sdk.transport,journal,async()=>{},f.reconcile,f.observe);
    await resumeFinancial(await journal.phase(f.id,"submit"),provider,hex(f.sdk.operatorKey),async(tx,descriptor)=>{
      assert.equal(descriptor,f.sdk.funding.contracts[hex(f.sdk.script.pkScript)].descriptor);
      return f.sdk.identity.sign(tx,[0]);
    });
    assert.equal(f.sdk.calls.submit.length,1);
    assert.deepEqual(f.sdk.calls.submit[0],f.sdk.request);
    assert.equal(f.sdk.calls.pending,1);assert.equal(f.sdk.calls.finalize.length,1);
    assert.equal(journal.operations.get(f.id)?.status,"observed");
  } finally {await f.close();}
});

test("a missing reply at each guarded phase recovers the original payment in the approving call", async () => {
  const f=await fixture({prepare:false});
  try {
    const provider=journaledOffchainProvider({
      async submitTx(tx, cps) {
        await f.sdk.transport.submitTx(tx,cps);
        throw new ProviderConfirmationRequired();
      },
      async finalizeTx(id, cps) {
        await f.sdk.transport.finalizeTx(id,cps);
        throw new ProviderConfirmationRequired();
      },
    },f.journal,async()=>{},f.reconcile,f.observe);
    await f.send(provider);
    assert.equal(f.sdk.calls.pending,1);
    assert.equal(f.sdk.calls.submit.length,1);
    assert.equal(f.sdk.calls.finalize.length,1);
    assert.equal(f.observations.count,1);
    assert.equal(f.journal.operations.get(f.id)?.status,"observed");
  } finally {await f.close();}
});

test("explicit recovery uses a durable saved submit reply when pending has disappeared; missing evidence stays uncertain", async()=>{
  const f=await fixture();
  try {
    let response:PendingTx|undefined;
    const interrupted={...f.sdk.transport,async submitTx(tx:string,cps:string[]) {
      response=await f.sdk.transport.submitTx(tx,cps);throw new Error("fixture lost reply");
    }};
    await assert.rejects(f.submit(journaledOffchainProvider(interrupted,f.journal,async()=>{},f.reconcile,f.observe)));
    f.sdk.pending.clear();
    const restored=crypto.randomUUID();await f.audit(restored);
    const journal=new FinancialJournal(restored,f.key);
    const ordinary=journaledOffchainProvider(f.sdk.transport,journal,async()=>{},f.reconcile,f.observe);
    await assert.rejects(resumeFinancial(await journal.phase(f.id,"submit"),ordinary,hex(f.sdk.operatorKey),tx=>f.sdk.identity.sign(tx)),ProviderConfirmationRequired);
    const uncertain={
      ...f.sdk.transport,
      async submitTx(){
        throw new ProviderConfirmationRequired();
      }
    };
    for(const lookupFailed of [false,true]){
      const provider=journaledOffchainProvider(f.sdk.transport,journal,async()=>{},async()=>{
        if(lookupFailed)throw new Error("private upstream details");
        return undefined;
      },f.observe,uncertain);
      await assert.rejects(f.submit(provider),error=>error instanceof FinancialPending&&
        (lookupFailed?/Confirmation is unavailable/:/Waiting for payment confirmation/).test(error.message)&&
        !error.message.includes("private upstream details"));
      assert.equal(journal.operations.get(f.id)?.status,"uncertain");
      assert.equal(f.sdk.calls.submit.length,1);assert.equal(f.sdk.calls.finalize.length,0);
    }
    let recoveries=0;
    const recovery={...f.sdk.transport,async submitTx(tx:string,cps:string[]) {
      recoveries++;assert.deepEqual({signedArkTx:tx,checkpointTxs:cps},f.sdk.request);
      return response!; // Fixture of the coordinator's durable exact receipt, not another SDK submit.
    }};
    const provider=journaledOffchainProvider(f.sdk.transport,journal,async()=>{},async()=>{throw new Error("fixture operator pending unavailable");},f.observe,recovery);
    await resumeFinancial(await journal.phase(f.id,"submit"),provider,hex(f.sdk.operatorKey),tx=>f.sdk.identity.sign(tx));
    assert.equal(recoveries,1);assert.equal(f.sdk.calls.submit.length,1);assert.equal(f.sdk.calls.finalize.length,1);
  } finally {await f.close();}
});

test("a release reuses only the exact payout this journal verified",async t=>{
  const f=await paidTradeFixture();
  t.after(()=>f.close());
  const journal=new FinancialJournal(f.seller.accountID,f.seller.recovery);
  const payout=await signPayout(f.wallet,f.seller,f.sellerMember,f.trade,f.early);
  const request=withholdCheckpoints(payout),id=financialPSBT(payout.signedArkTx).id;
  const payment={member:f.sellerMember,snapshot:checkpointTrade(f.trade),destination:"fixture",
    pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs};
  await journal.preparePayment(request,payment);
  const decode=t.mock.method(Transaction,"fromPSBT");
  assert.equal(journal.verifyPayment(request,structuredClone(payment)),id);
  assert.equal(decode.mock.callCount(),0);
  assert.throws(()=>journal.verifyPayment(request,{...payment,checkpointTxs:payment.checkpointTxs.slice(1)}),/checkpoint/);
  assert.throws(()=>journal.verifyPayment(request,{...payment,member:{...payment.member,generation:crypto.randomUUID()}}),/payout consent/);
  decode.mock.resetCalls();
  const reopened=new FinancialJournal(f.seller.accountID,f.seller.recovery);
  assert.equal(reopened.verifyPayment(request,payment),id);
  assert.ok(decode.mock.callCount()>0);
});

test("a fresh seller checks the reply during strict commit and never finalizes early",async t=>{
  const f=await paidTradeFixture();
  t.after(()=>f.close());
  const payout=await signPayout(f.wallet,f.seller,f.sellerMember,f.trade,f.early),request=withholdCheckpoints(payout);
  const id=financialPSBT(payout.signedArkTx).id,operator=f.data.operator;
  const sign=async(tx:string)=>psbtString(await f.operator.sign(financialPSBT(tx)));
  const valid={arkTxid:id,finalArkTx:await sign(request.signedArkTx),signedCheckpointTxs:await Promise.all(request.checkpointTxs.map(sign))};
  const payment={member:f.sellerMember,snapshot:{...checkpointTrade(f.trade),state:"releasing" as const},
    destination:"fixture",pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs};
  for(const mode of ["verified","bad signature","storage failure","changed response","implicit commit"] as const)await t.test(mode,async t=>{
    const journal=new FinancialJournal(crypto.randomUUID(),f.seller.recovery);
    await journal.preparePayment(request,payment);
    const reply=structuredClone(valid);
    if(mode==="bad signature")reply.finalArkTx=request.signedArkTx;
    const events:string[]=[];
    const commit=IDBTransaction.prototype.commit,decode=Transaction.fromPSBT;
    if(mode==="implicit commit"){
      const descriptor=Object.getOwnPropertyDescriptor(IDBTransaction.prototype,"commit")!;
      Reflect.deleteProperty(IDBTransaction.prototype,"commit");
      t.after(()=>{Object.defineProperty(IDBTransaction.prototype,"commit",descriptor);});
    }else t.mock.method(IDBTransaction.prototype,"commit",function(this:IDBTransaction){
      events.push("committing");
      this.addEventListener("complete",()=>{
        events.push("committed");
        if(mode==="changed response"){
          reply.finalArkTx=request.signedArkTx;
          reply.signedCheckpointTxs.length=0;
        }
      });
      if(mode==="storage failure")this.abort();else commit.call(this);
    });
    t.mock.method(Transaction,"fromPSBT",(...args:Parameters<typeof decode>)=>{
      if(events.at(-1)==="committing")events.push("checking");
      return decode.apply(Transaction,args);
    });
    const provider=journaledOffchainProvider({
      async submitTx(){events.push("submit");return reply;},
      async finalizeTx(){events.push("finalized");},
    },journal,async(_id,phase)=>{if(phase==="finalize")events.push("authorized");},
      async()=>assert.fail("no pending lookup"),async()=>true);
    const resume=async()=>resumeFinancial(await journal.phase(id,"submit"),provider,operator,async()=>assert.fail("no new signature"));
    if(mode==="verified"||mode==="changed response"||mode==="implicit commit"){
      await resume();
      assert.deepEqual(events,mode==="implicit commit"?["submit","authorized","finalized"]:
        ["submit","committing","checking","committed","authorized","finalized"]);
      assert.deepEqual(await journal.response(id),valid);
      const final=await journal.saved(id,"finalize");
      assert.deepEqual(final?.stage==="finalize"&&final.response,valid);
      return;
    }
    if(mode==="storage failure"){
      await assert.rejects(resume(),/Could not save financial dispatch evidence/);
      assert.equal(await journal.response(id),undefined);
      assert.equal(journal.operations.get(id)?.status,"uncertain");
    }else{
      await assert.rejects(resume(),/missing signatures/i);
      assert.deepEqual(await journal.response(id),reply);
      await assert.rejects(resume(),/missing signatures/i);
      assert.deepEqual(events,["submit","committing","checking","committed"]);
    }
    assert.equal(await journal.saved(id,"finalize"),undefined);
  });
});

for(const hint of ["none","ready","stale","failed","session changed"] as const)
test(`an interrupted payout withholds checkpoint shares until finalize and verifies exact outputs: ${hint} hint`,async t=>{
  const f=await paidTradeFixture();
  t.after(()=>f.close());
  const journal=new FinancialJournal(f.seller.accountID,f.seller.recovery);
  const payout=await signPayout(f.wallet,f.seller,f.sellerMember,f.trade,f.early),request=withholdCheckpoints(payout);
  const id=financialPSBT(payout.signedArkTx).id,operator=f.data.operator;
  await journal.preparePayment(request,{member:f.sellerMember,snapshot:checkpointTrade(f.trade),
    destination:"fixture",pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs});
  const sign=async(tx:string)=>psbtString(await f.operator.sign(financialPSBT(tx)));
  const txs=await Promise.all([request.signedArkTx,...request.checkpointTxs].map(sign));
  const steps:string[]=[];
  let notify:(()=>void)|undefined;
  const provider=journaledOffchainProvider({
    async submitTx(tx,cps){
      assert.deepEqual({signedArkTx:tx,checkpointTxs:cps},request);
      throw new ProviderConfirmationRequired();
    },
    submitIndex:{reader:{async getVirtualTxs(){steps.push("index");return {txs:txs.toReversed()};}},active:operator},
    watchFinalization(operation,check){
      assert.equal(operation,id);
      notify=check;
      return ()=>{notify=undefined;};
    },
    async finalizeTx(operation,cps){
      assert.equal(operation,id);
      for(const [i,cp] of cps.entries()){
        const shares=financialPSBT(cp).getInput(0).tapScriptSig!;
        assert.deepEqual(shares.filter(([key])=>hex(key.pubKey)!==operator),financialPSBT(payout.checkpointTxs[i]).getInput(0).tapScriptSig);
      }
      if(hint!=="none"){
        notify!();notify!();
        assert.equal(steps.at(-1),"observe");
        assert.notEqual(journal.operations.get(id)?.status,"observed");
        if(hint==="session changed")journal.invalidateFinalize();
      }
      steps.push("reply");
    },
  },journal,async(_id,stage)=>{steps.push(stage);},async()=>undefined,async(saved,reply)=>{
    assert.deepEqual(saved,request);
    assert.equal(reply.arkTxid,id);
    steps.push("observe");
    if(steps.includes("reply"))return true;
    if(hint==="failed")throw new Error("indexer unavailable");
    return hint!=="stale";
  },undefined,()=>"writer");
  const finished=resumeFinancial(await journal.phase(id,"submit"),provider,operator,async()=>assert.fail("No new wallet signature required."));
  if(hint==="session changed"){
    await assert.rejects(finished,/authority changed/);
    assert.notEqual(journal.operations.get(id)?.status,"observed");
    assert.equal(notify,undefined);
    return;
  }
  await finished;
  assert.equal(notify,undefined);
  assert.deepEqual(steps,["submit","index","finalize",...hint==="none"?[]:["observe"],"reply",...hint==="ready"?[]:["observe"]]);
  assert.equal(journal.operations.get(id)?.status,"observed");
});

test("a lost submit with empty pending and no writer reply recovers only verified operator shares",async t=>{
  const f=await fixture();
  t.after(()=>f.close());
  let accepted!:PendingTx,scope="writer:1",reads=0,signs=0;
  const operator=hex(f.sdk.operatorKey);
  const lost={...f.sdk.transport,async submitTx(tx:string,cps:string[]){
    accepted=await f.sdk.transport.submitTx(tx,cps);
    f.sdk.pending.clear();
    throw new Error("fixture lost submit reply");
  }};
  await assert.rejects(f.submit(journaledOffchainProvider(lost,f.journal,async()=>{},f.reconcile,f.observe)),/lost submit/);
  const journal=new FinancialJournal(f.account,f.key);
  const txs=[...accepted.signedCheckpointTxs,accepted.finalArkTx];
  const ids=[f.id,...f.sdk.built.checkpoints.map(tx=>tx.id)];
  let reply=txs,changeScope=false,allowFinalize=false;
  const reader={async getVirtualTxs(request:string[]){
    reads++;
    assert.deepEqual(request,ids);
    if(changeScope)scope="writer:2";
    return {txs:reply};
  }};
  const provider=journaledOffchainProvider({...f.sdk.transport,submitIndex:{reader,active:operator}},journal,
    async(_id,stage)=>{if(stage==="finalize"&&!allowFinalize)throw new Error("fixture finalize blocked");},
    f.reconcile,f.observe,{...f.sdk.transport,async submitTx(){throw new ProviderConfirmationRequired();}},()=>scope);
  const resume=async()=>resumeFinancial(await journal.phase(f.id,"submit"),provider,operator,async tx=>{
    signs++;
    return f.sdk.identity.sign(tx,[0]);
  });
  const bad=financialPSBT(txs[0]);
  const shares=bad.getInput(0).tapScriptSig!;
  shares[0][1][0]^=1;
  bad.updateInput(0,{tapScriptSig:undefined},true);
  bad.updateInput(0,{tapScriptSig:shares},true);
  for(reply of [[],[...f.sdk.request.checkpointTxs,accepted.finalArkTx],[psbtString(bad),accepted.finalArkTx],txs]){
    changeScope=reply===txs;
    await assert.rejects(resume(),ProviderConfirmationRequired);
    assert.equal(await journal.response(f.id),undefined);
    assert.equal(journal.operations.get(f.id)?.status,"uncertain");
  }
  assert.equal(signs,0);
  changeScope=false;
  await assert.rejects(resume(),/finalize blocked/);
  assert.equal(f.sdk.calls.finalize.length,0);
  assert.deepEqual(await journal.response(f.id),accepted);
  assert.equal(journal.operations.get(f.id)?.status,"uncertain");
  allowFinalize=true;
  await resume();
  assert.equal(reads,5);
  assert.equal(signs,1);
  assert.equal(f.sdk.calls.submit.length,1);
  assert.equal(f.sdk.calls.finalize.length,1);
  assert.equal(f.observations.count,1);
  assert.equal(journal.operations.get(f.id)?.status,"observed");
});

for(const interrupted of [false,true]) test(`saved finalize bytes resume without re-signing after ${interrupted?"a lost acknowledgement":"an unsent restored checkpoint"}`,async()=>{
  const f=await fixture();
  try {
    const first=journaledOffchainProvider(f.sdk.transport,f.journal,async()=>{},f.reconcile,f.observe);
    const response=await f.submit(first);
    const final=await f.finalCheckpoints(response);
    await f.journal.prepare(f.id,finalRecord({arkTxid:f.id,finalCheckpointTxs:final},response));
    const record=await recoveryRecord(f.account,`financial:${f.id}:finalize`);
    if(interrupted) {await f.journal.attempt(record!);await f.sdk.transport.finalizeTx(f.id,final);f.observations.available=false;}
    const account=crypto.randomUUID();const restored=await f.audit(account);
    const journal=new FinancialJournal(account,f.key,restored);
    const guarded={...f.sdk.transport,async finalizeTx(id:string,cps:string[]) {
      assert.deepEqual(cps,final);
      if(!interrupted) await f.sdk.transport.finalizeTx(id,cps);
      f.observations.available=true; // Saved coordinator acknowledgement; never repeat an attempted call.
    }};
    const provider=journaledOffchainProvider(f.sdk.transport,journal,async()=>{},f.reconcile,f.observe,guarded);
    const sign=async()=>{throw new Error("Saved final checkpoints must not be re-signed");};
    await resumeFinancial(await journal.phase(f.id,"submit"),provider,hex(f.sdk.operatorKey),sign);
    await resumeFinancial(await journal.phase(f.id,"submit"),provider,hex(f.sdk.operatorKey),sign);
    assert.equal(f.sdk.calls.submit.length,1);assert.equal(f.sdk.calls.finalize.length,1);
    assert.equal((await recoveryRecord(account,`financial:${f.id}:finalize`))!.event.id,record!.event.id);
    assert.equal(journal.operations.get(f.id)?.status,"observed");
  } finally {await f.close();}
});

for (const phase of ["submit", "finalize"] as const) {
  test(`${phase} stays known unsent after authority failure, a complete audit and journal reopen`, async () => {
    const f = await fixture();
    try {
      let failing = false;
      const authorize = async (_id: string, current: string) => {
        if (failing && phase === current)
          throw new Error("fixture authority unavailable");
      };
      const makeProvider = () => journaledOffchainProvider(f.sdk.transport,
        new FinancialJournal(f.account, f.key), authorize, f.reconcile, f.observe);
      let provider = makeProvider();
      let effect: () => Promise<unknown>;
      if (phase === "submit") effect = () => f.submit(provider);
      else {
        const response = await f.submit(provider);
        const final = await f.finalCheckpoints(response);
        effect = () => provider.finalizeTx(f.id, final);
      }
      failing = true;
      await assert.rejects(effect(), /authority/);
      assert.equal(f.sdk.calls[phase].length, 0);
      const entity = `financial:${f.id}:${phase}`;
      const before = await recoveryRecord(f.account, entity);
      assert.equal(before?.dispatch?.state, "prepared");
      failing = false;
      await f.audit(); // Same install path as the worker: every replica pending flag becomes zero.
      const after = await recoveryRecord(f.account, entity);
      assert.equal(after?.pending, 0);
      assert.equal(after?.dispatch?.state, "prepared");
      assert.equal(after?.event.id, before?.event.id);
      provider = makeProvider();
      await effect();
      await effect();
      assert.equal(f.sdk.calls[phase].length, 1);
      assert.equal(f.sdk.calls.pending, 0);
    } finally { await f.close(); }
  });
}

for (const phase of ["submit", "finalize"] as const) {
test(`phrase-only restore cannot invent unsent ${phase} evidence, even when no transport ran`, async () => {
  const f = await fixture();
  try {
    let provider = journaledOffchainProvider(f.sdk.transport, f.journal, async (_id,stage) => {
      if(stage===phase)throw new Error("authority unavailable");
    }, f.reconcile, f.observe);
    let effect: () => Promise<unknown>;
    if (phase === "submit") effect = () => f.submit(provider);
    else {
      const response = await f.submit(provider);
      const final = await f.finalCheckpoints(response);
      effect = () => provider.finalizeTx(f.id, final);
    }
    await assert.rejects(effect(),/authority unavailable/);
    const restored = crypto.randomUUID();
    await f.audit(restored);
    assert.equal((await recoveryRecord(restored, `financial:${f.id}:${phase}`))?.dispatch, undefined);
    provider = journaledOffchainProvider(f.sdk.transport,
      new FinancialJournal(restored, f.key), async () => {}, f.reconcile, f.observe);
    await assert.rejects(effect(), ProviderConfirmationRequired);
    assert.equal(f.sdk.calls[phase].length, 0);
    assert.equal(f.sdk.calls.pending, phase === "submit" ? 1 : 0);
  } finally { await f.close(); }
});
}

test("an audit using a stale snapshot cannot erase an attempted dispatch or its encrypted response", async () => {
  const f = await fixture();
  try {
    const record = await f.journal.prepare(f.id,f.value);
    const provider = journaledOffchainProvider(f.sdk.transport, f.journal, async () => {}, f.reconcile, f.observe);
    const response = await f.submit(provider);
    await saveRecovery(f.account, { ...record, pending: 0 });
    const saved = await recoveryRecord(f.account, record.entity);
    assert.equal(saved?.dispatch?.state, "attempted");
    assert.deepEqual(await f.journal.response(f.id), response);
    assert.ok(!JSON.stringify(saved).includes(response.finalArkTx));
    assert.equal(f.sdk.calls.submit.length, 1);
  } finally { await f.close(); }
});

for (const delegated of [false,true]) test(`lost submit response restores exact bytes and queries pending only on the uncertain retry (${delegated ? "delegated" : "ordinary"} input)`, async () => {
  const f = await fixture({delegated});
  try {
    const transport = { ...f.sdk.transport, async submitTx(tx: string, cps: string[]) {
      await f.sdk.transport.submitTx(tx, cps);
      throw new Error("fixture submit response interrupted");
    } };
    let provider = journaledOffchainProvider(transport, f.journal, async () => {}, f.reconcile, f.observe);
    await assert.rejects(f.submit(provider), /interrupted/);
    assert.equal(f.sdk.calls.pending, 0);
    const restored = crypto.randomUUID();
    await f.audit(restored);
    provider = journaledOffchainProvider(transport,
      new FinancialJournal(restored, f.key), async () => {}, f.reconcile, f.observe);
    const response = await f.submit(provider);
    assert.equal(f.sdk.calls.pending, 1);
    assert.equal(f.sdk.calls.submit.length, 1);
    await provider.finalizeTx(f.id, await f.finalCheckpoints(response));
    assert.equal(f.sdk.calls.finalize.length, 1);
    assert.equal((await f.audit(restored))[0].status, "observed");
  } finally { await f.close(); }
});

test("normal acknowledged work completes through worker reconciliation without another finalize", async () => {
  const f = await fixture();
  try {
    f.observations.available = false;
    const provider = journaledOffchainProvider(f.sdk.transport, f.journal, async () => {}, f.reconcile, f.observe);
    const response = await f.submit(provider);
    const final = await f.finalCheckpoints(response);
    await assert.rejects(provider.finalizeTx(f.id, final), ProviderConfirmationRequired);
    assert.equal((await recoveryRecord(f.account, `financial:${f.id}:finalize`))?.dispatch?.state, "acknowledged");
    assert.equal(f.journal.operations.get(f.id)?.status, "uncertain");
    await f.journal.reconcile(f.observe);
    assert.equal(f.journal.operations.get(f.id)?.status, "uncertain");
    f.observations.available = true;
    await f.journal.reconcile(f.observe);
    assert.equal(f.journal.operations.get(f.id)?.status, "observed");
    const reads = f.observations.count;
    await f.journal.reconcile(f.observe);
    await provider.finalizeTx(f.id, final);
    assert.equal(f.observations.count, reads);
    assert.equal(f.sdk.calls.finalize.length, 1);
    assert.equal(f.sdk.calls.pending, 0);
  } finally { await f.close(); }
});

for (const delegated of [false,true]) test(`lost finalization response completes from exact outputs after phrase-only restore (${delegated ? "delegated" : "ordinary"} input)`, async () => {
  const f = await fixture({delegated});
  try {
    const transport = { ...f.sdk.transport, async finalizeTx(id: string, cps: string[]) {
      await f.sdk.transport.finalizeTx(id, cps);
      throw new Error("fixture acknowledgement interrupted");
    } };
    let provider = journaledOffchainProvider(transport, f.journal, async () => {}, f.reconcile, f.observe);
    const response = await f.submit(provider);
    const final = await f.finalCheckpoints(response);
    await assert.rejects(provider.finalizeTx(f.id, final), /interrupted/);
    const restored = crypto.randomUUID();
    await f.audit(restored);
    provider = journaledOffchainProvider(transport,
      new FinancialJournal(restored, f.key), async () => {}, f.reconcile, f.observe);
    await provider.finalizeTx(f.id, final);
    await provider.finalizeTx(f.id, final);
    assert.equal(f.sdk.calls.finalize.length, 1);
    assert.equal((await f.audit(restored))[0].status, "observed");
    const reads=f.observations.count;
    await assert.rejects(f.observe(f.sdk.request,{...response,signedCheckpointTxs:f.sdk.request.checkpointTxs}),/missing tapScriptSig/);
    assert.equal(f.observations.count,reads);
    f.observations.coins = f.observations.coins.map(c => ({ ...c, value: c.value + 1 }));
    await assert.rejects(f.observe(f.sdk.request, response), /differs/);
    await assert.rejects(finalizationObserved(f.indexer, f.sdk.request, response, "00".repeat(32)));
  } finally { await f.close(); }
});

test("session release timings survive journal reopen without changing exact retry bytes",async()=>{
  const f=await fixture();try{
    const transport={...f.sdk.transport,async finalizeTx(id:string,cps:string[]){
      await f.sdk.transport.finalizeTx(id,cps);throw new Error("fixture lost final reply");
    }};
    let provider=journaledOffchainProvider(transport,f.journal,async()=>{},f.reconcile,f.observe);
    const response=await f.submit(provider),final=await f.finalCheckpoints(response);
    await assert.rejects(provider.finalizeTx(f.id,final),/lost final reply/);
    const before=await recordedTimings(f.account,f.id);
    assert.ok(before.some(span=>span.step==="finalize SDK/coordinator"&&span.outcome==="failed"));
    assert.ok(before.some(span=>span.step==="finalize authorization"&&span.outcome==="completed"));
    const original=JSON.stringify((await recoveryRecord(f.account,`financial:${f.id}:finalize`))!.event);
    const reopened=new FinancialJournal(f.account,f.key,await f.audit());
    provider=journaledOffchainProvider(transport,reopened,async()=>{},f.reconcile,f.observe);
    await provider.finalizeTx(f.id,final);
    const after=await recordedTimings(f.account,f.id);
    for(const span of before)assert.deepEqual(after.find(saved=>saved.id===span.id),span);
    assert.equal(JSON.stringify((await recoveryRecord(f.account,`financial:${f.id}:finalize`))!.event),original);
    assert.equal(f.sdk.calls.finalize.length,1);
    assert.ok(after.every(span=>span.elapsedMs!>=0&&Object.values(span.counters!).every(Number.isFinite)));
    assert.ok((await localRecovery(f.account)).every(saved=>!saved.entity.startsWith("timing")),"diagnostics never enter replicas");
  }finally{await f.close();}
});

test("session timing starts immediately while work is pending; failed retries append spans",async()=>{
  const account=crypto.randomUUID(),id=crypto.randomUUID();let enter!:()=>void,finish!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),held=new Promise<void>(resolve=>{finish=resolve;});
  const work=measured(account,id,"held dispatch",async()=>{enter();await held;});
  await entered;const [pending]=await recordedTimings(account,id);
  assert.equal(pending.outcome,"running");assert.equal(pending.elapsedMs,undefined);
  finish();await work;
  await assert.rejects(measured(account,id,"held dispatch",async()=>{throw new Error("interrupted");}));
  const samples=await recordedTimings(account,id);
  assert.equal(samples.length,2);assert.equal(samples.find(span=>span.id===pending.id)?.outcome,"completed");
  assert.equal(samples.filter(span=>span.outcome==="failed").length,1);
});

test("readiness retry reuses the registered exact phase while rechecking authority without a relay read",async()=>{
  const f=await fixture();try{
    let ready=false,registered:FinancialOperation|undefined;
    const provider=journaledOffchainProvider(f.sdk.transport,f.journal,async(_id,phase)=>{
      if(phase!=="finalize")return;
      if(!ready)throw new Error("peer recovery pending");
      assert.equal(f.journal.operations.get(f.id),registered,"unchanged validated phase must not be registered/verified again");
    },f.reconcile,f.observe);
    const response=await f.submit(provider),final=await f.finalCheckpoints(response);
    await assert.rejects(provider.finalizeTx(f.id,final),/peer recovery pending/);
    registered=f.journal.operations.get(f.id)!;
    const original=(await recoveryRecord(f.account,`financial:${f.id}:finalize`))!.event;
    const reads=f.b.reads.length;ready=true;f.b.hideRecords=true;
    await provider.finalizeTx(f.id,final);
    assert.equal(f.b.reads.length,reads);
    assert.equal(f.sdk.calls.finalize.length,1);
    assert.deepEqual((await recoveryRecord(f.account,`financial:${f.id}:finalize`))!.event,original);
    await assert.rejects(provider.finalizeTx(f.id,[...final].reverse().concat(final[0])),/checkpoint/i);
  }finally{await f.close();}
});

test("empty pending and unobserved finalizations never authorize repeating uncertain effects", async () => {
  const f = await fixture();
  try {
    const transport = { ...f.sdk.transport, async submitTx(tx: string, cps: string[]) {
      await f.sdk.transport.submitTx(tx, cps);
      throw new Error("fixture response interrupted");
    } };
    const provider = journaledOffchainProvider(transport, f.journal, async () => {}, f.reconcile, f.observe);
    await assert.rejects(f.submit(provider), /interrupted/);
    f.sdk.pending.clear();
    await f.audit();
    await assert.rejects(f.submit(provider), ProviderConfirmationRequired);
    assert.equal(f.sdk.calls.submit.length, 1);
  } finally { await f.close(); }
  const g = await fixture();
  try {
    g.observations.available = false;
    const provider = journaledOffchainProvider(g.sdk.transport, g.journal, async () => {}, g.reconcile, g.observe);
    const response = await g.submit(provider);
    const final = await g.finalCheckpoints(response);
    await assert.rejects(provider.finalizeTx(g.id, final), ProviderConfirmationRequired);
    await assert.rejects(provider.finalizeTx(g.id, final), ProviderConfirmationRequired);
    assert.equal(g.sdk.calls.finalize.length, 1);
  } finally { await g.close(); }
});

test("overlapping exact calls coalesce effects; changed bytes cannot replace a saved payment", async () => {
  const f = await fixture();
  try {
    const provider = journaledOffchainProvider(f.sdk.transport, f.journal, async () => {}, f.reconcile, f.observe);
    const checkpoints = [...f.sdk.request.checkpointTxs];
    const first = provider.submitTx(f.sdk.request.signedArkTx, checkpoints);
    checkpoints.length = 0;
    const [a, b] = await Promise.all([first, f.submit(provider)]);
    assert.deepEqual(a, b);
    const final = await f.finalCheckpoints(a);
    const copy = [...final];
    const finalizing = provider.finalizeTx(f.id, copy);
    copy.length = 0;
    await Promise.all([finalizing, provider.finalizeTx(f.id, final)]);
    assert.equal(f.sdk.calls.submit.length, 1);
    assert.equal(f.sdk.calls.finalize.length, 1);
    assert.equal(f.a.writes.length+f.b.writes.length,0);
    await f.outbox.flush();
    assert.equal(f.a.writes.length,3);
    assert.equal(f.b.writes.length,3);
    await assert.rejects(provider.submitTx(psbtString(f.sdk.built.arkTx), f.sdk.request.checkpointTxs), /cannot be replaced/);
    await assert.rejects(provider.finalizeTx(f.id, [...final, ...final]), /checkpoint|match/i);
    const heads = await f.replicas.restore();
    const wrong=structuredClone(heads);
    const request=(wrong.get(`financial:${f.id}:finalize`)!.record.payload as ReturnType<typeof finalRecord>).request;
    request.arkTxid="ff".repeat(32);
    assert.throws(()=>financialOperations(wrong),/different transaction ID/);
    request.arkTxid=f.id;
    request.finalCheckpointTxs=[...final,...final];
    assert.throws(()=>financialOperations(wrong),/checkpoint/i);
    heads.delete(`financial:${f.id}:submit`);
    assert.throws(() => financialOperations(heads), /exact submission/);
  } finally { await f.close(); }
});

test("completion backup failure retries the exact saved observation without repeating effects", {timeout:10000},async () => {
  const f = await fixture();
  let stop=()=>{};
  try {
    const transport = { ...f.sdk.transport, async finalizeTx(id: string, cps: string[]) {
      await f.sdk.transport.finalizeTx(id, cps);
      f.b.hideRecords = true;
    } };
    const provider = journaledOffchainProvider(transport, f.journal, async () => {}, f.reconcile, f.observe);
    const response = await f.submit(provider);
    const final = await f.finalCheckpoints(response);
    await provider.finalizeTx(f.id, final);
    await f.outbox.flush();
    const saved = await recoveryRecord(f.account, `financial:${f.id}:observed`);
    await provider.finalizeTx(f.id, final);
    assert.equal(f.journal.operations.get(f.id)?.backupPending, true);
    assert.equal(f.observations.count, 1);
    const acknowledged=new Promise<void>(resolve=>{stop=watchRecoveryRecords(f.account,record=>{if(record.entity===saved?.entity&&!record.pending)resolve();});});
    f.b.hideRecords = false;
    await provider.finalizeTx(f.id, final);
    await f.outbox.flush();
    await acknowledged;
    assert.equal((await recoveryRecord(f.account, `financial:${f.id}:observed`))?.event.id, saved?.event.id);
    assert.equal(f.sdk.calls.finalize.length, 1);
    assert.ok((await localRecovery(f.account)).every(record => !record.pending));
  } finally { stop();await f.close(); }
});

test("a cached completion must authenticate its exact operation before returning success", async () => {
  const f = await fixture();
  try {
    const provider = journaledOffchainProvider(f.sdk.transport, f.journal, async () => {}, f.reconcile, f.observe);
    const response = await f.submit(provider);
    const final = await f.finalCheckpoints(response);
    await provider.finalizeTx(f.id, final);
    const otherID = "02".repeat(32);
    const payload = { stage: "observed", arkTxid: otherID };
    const event = recoveryBundle(f.key, {
      domain: "arket.recovery.v2", network: "mutinynet",
      entity: `financial:${otherID}:observed`, revision: 1, parent: null, payload,
    }).event;
    await saveRecovery(f.account, { entity: `financial:${f.id}:observed`, event,
      digest: recoveryDigest(payload), pending: 0 });
    await assert.rejects(provider.finalizeTx(f.id, final), /Invalid financial/);
    assert.equal(f.sdk.calls.finalize.length, 1);
  } finally { await f.close(); }
});

test("new operations register before authorization and concurrent update hints observe once without an audit", async t => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    f.observations.available = false;
    const provider = journaledOffchainProvider(f.sdk.transport, f.journal, async (id, phase) => {
      assert.ok(f.journal.operations.get(id)?.stages.has(phase));
    }, f.reconcile, f.observe);
    const response = await f.submit(provider);
    await assert.rejects(provider.finalizeTx(f.id, await f.finalCheckpoints(response)), ProviderConfirmationRequired);
    assert.equal(f.journal.operations.size, 1);
    f.observations.available = true;
    const before = f.observations.count;
    const observer = async (...args: Parameters<typeof f.observe>) => { await gate; return f.observe(...args); };
    const hints = Array.from({ length: 20 }, () => f.journal.reconcile(observer));
    assert.ok(hints.every(promise => promise === hints[0]));
    release();
    await Promise.all(hints);
    assert.equal(f.observations.count - before, 1);
    assert.equal(f.journal.operations.get(f.id)?.status, "observed");
    const reads = f.observations.count;
    await f.journal.reconcile(f.observe);
    assert.equal(f.observations.count, reads);
    for (const replica of [f.a, f.b])
      assert.ok(replica.reads.every(filter => filter.ids?.length), "checkpoint readback must be scoped to exact event IDs");
    t.diagnostic(JSON.stringify({ fixture: "20 concurrent financial hints", exactOutputObservations: 1,
      completedOperationRescans: 0, archiveReads: 0 }));
  } finally { release(); await f.close(); }
});

test("a final SDK hint during a stale empty observation requests one fresh pass without a new phase", async () => {
  const f = await fixture();
  let release!: () => void;
  let started!: () => void;
  const staleResult = new Promise<void>(resolve => { release = resolve; });
  const emptyRead = new Promise<void>(resolve => { started = resolve; });
  try {
    f.observations.available = false;
    const provider = journaledOffchainProvider(f.sdk.transport, f.journal, async () => {}, f.reconcile, f.observe);
    const response = await f.submit(provider);
    await assert.rejects(provider.finalizeTx(f.id, await f.finalCheckpoints(response)), ProviderConfirmationRequired);
    const before = f.observations.count;
    let reads = 0;
    const observer = async (...args: Parameters<typeof f.observe>) => {
      const observed = await f.observe(...args);
      if (++reads === 1) {
        assert.equal(observed, false);
        started();
        await staleResult;
      }
      return observed;
    };
    const reconciliation = f.journal.reconcile(observer);
    await emptyRead; // The first observation already captured an empty result.
    f.observations.available = true;
    // The final SDK update arrives before that older result returns. No new
    // financial phase or later manual check may be needed to finish the flow.
    const hints = Array.from({ length: 20 }, () => f.journal.reconcile(observer));
    assert.ok(hints.every(hint => hint === reconciliation));
    release();
    await reconciliation;
    assert.equal(reads, 2);
    assert.equal(f.observations.count - before, 2);
    assert.equal(f.journal.operations.get(f.id)?.status, "observed");
    await f.journal.reconcile(observer);
    assert.equal(reads, 2); // Completed operations are not observed again.
    assert.equal(f.sdk.calls.submit.length, 1);
    assert.equal(f.sdk.calls.finalize.length, 1);
    assert.equal(f.sdk.calls.pending, 0);
  } finally { release(); await f.close(); }
});

test("observed Bitcoin is reported before a stalled completion backup finishes", async t => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const provider = journaledOffchainProvider(f.sdk.transport, f.journal, async () => {}, f.reconcile, f.observe);
    const response = await f.submit(provider);
    const final = await f.finalCheckpoints(response);
    // Hold replica readback while the local completion becomes visible.
    const transport = { ...f.sdk.transport, async finalizeTx(id: string, cps: string[]) {
      await f.sdk.transport.finalizeTx(id, cps);
      f.b.beforeRead = () => gate;
    } };
    const finishing = journaledOffchainProvider(transport, f.journal, async () => {}, f.reconcile, f.observe);
    const started = performance.now();
    await finishing.finalizeTx(f.id, final);
    const observedWaitMs = performance.now() - started;
    assert.equal(f.journal.operations.get(f.id)?.status, "observed");
    assert.equal(f.journal.operations.get(f.id)?.backupPending, true);
    assert.equal(f.a.writes.length+f.b.writes.length,0);
    const reopened = new FinancialJournal(f.account, f.key);
    await reopened.loadHistory(()=>true);
    const restored = reopened.operations.get(f.id)!;
    assert.equal(restored.status, "observed");
    assert.equal(restored.backupPending, true, "reopening history while the last replica is stalled");
    const get=IDBObjectStore.prototype.get;
    const missing=t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,key:IDBValidKey|IDBKeyRange){
      return get.call(this,key===`financial:${f.id}:observed`?"missing-receipt":key);
    });
    await reopened.replicationChanged();
    missing.mock.restore();
    assert.equal(restored.backupPending, true, "a missing backup record cannot acknowledge a replica");
    const replication = f.outbox.flush();
    await finishing.finalizeTx(f.id, final); // Returns observed while background readback is held.
    release(); await replication;
    await f.journal.replicationChanged();
    assert.equal(f.journal.operations.get(f.id)?.backupPending, false);
    const checking=reopened.replicationChanged();
    // A journal phase registration replaces the entry while IndexedDB is open.
    reopened.operations.set(f.id,{...restored,stages:new Map(restored.stages)});
    await checking;
    assert.equal(reopened.operations.get(f.id)?.backupPending, false);
    assert.equal(f.sdk.calls.finalize.length, 1);
    assert.equal(f.observations.count, 1);
    t.diagnostic(JSON.stringify({ fixture: "completion replica readback held", observedWaitMs: +observedWaitMs.toFixed(2),
      waitedForCompletionBackup: false, criticalPathPublications: 0, criticalPathReadbacks: 0 }));
  } finally { release(); await f.close(); }
});

test("reconciliation bounds observations to four and includes phases registered during the current pass", async () => {
  const f = await fixture({prepare:false});
  let release!: () => void; let ready!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { ready = resolve; });
  let active = 0; let maximum = 0; let reads = 0;
  const add = async () => {
    const sdk = await takeFundingFixture();
    const id = sdk.built.arkTx.id;
    await f.journal.prepareFunding(sdk.request,sdk.funding);
    const response = await sdk.transport.submitTx(sdk.request.signedArkTx, sdk.request.checkpointTxs);
    const finalCheckpointTxs = await Promise.all(response.signedCheckpointTxs.map(async cp =>
      psbtString(await sdk.identity.sign(financialPSBT(cp)))));
    await f.journal.prepare(id, finalRecord({arkTxid:id,finalCheckpointTxs},response));
  };
  try {
    for (let i = 0; i < 4; i++) await add();
    const observing = f.journal.reconcile(async () => {
      active++; reads++; maximum = Math.max(maximum, active);
      if (active === 4) ready();
      await gate;
      active--;
      return true;
    });
    await started;
    await add(); await add(); // Same path as new financial work, without an audit.
    const joined = f.journal.reconcile(f.observe);
    assert.equal(joined, observing);
    release(); await observing;
    assert.equal(reads, 6); assert.equal(maximum, 4);
    assert.equal([...f.journal.operations.values()].filter(o => o.status === "observed").length, 6);
    await f.journal.reconcile(f.observe);
    assert.equal(reads, 6);
  } finally { release(); await f.close(); }
});

test("a superseded receipt cannot retire arbitrary or uncertain financial work",async()=>{
  const f=await fixture();try{
    await assert.rejects(f.journal.prepare(f.id,{stage:"superseded",replacement:"ab".repeat(32)}),/exact observed cooperative refund/);
    const invalid=recoveryBundle(f.key,{domain:"arket.recovery.v2",network:"mutinynet",entity:`financial:${f.id}:superseded`,revision:1,parent:null,
      payload:{stage:"superseded",replacement:f.id}}).event;
    const heads=await f.replicas.restore((await localRecovery(f.account)).map(row=>row.event).concat(invalid));
    assert.throws(()=>financialOperations(heads),/exact observed cooperative refund/);
    assert.equal(f.journal.operations.get(f.id)?.status,"uncertain");
    assert.equal(await recoveryRecord(f.account,`financial:${f.id}:superseded`),undefined);
  }finally{await f.close();}
});

type ApprovalFixture=Awaited<ReturnType<typeof tradeCryptoFixture>>;
async function retainApproval(journal:FinancialJournal,f:ApprovalFixture,snapshot=f.trade,payout=f.early){
  await journal.preparePayment(withholdCheckpoints(payout),
    {destination:"fixture",member:f.buyerMember,snapshot:checkpointTrade(snapshot),
      pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs,purpose:"recipient-approval"});
  return financialPSBT(payout.signedArkTx).id;
}

for(const outcome of ["verified","preview in flight","ineligible","session changed"] as const)
test(`buyer signing overlaps seller lock verification without committing early (${outcome})`,{timeout:15000},async t=>{
  const f=await tradeCryptoFixture("seller"),account=crypto.randomUUID();
  t.after(()=>f.close());
  const journal=new FinancialJournal(account,f.buyer.recovery);
  const trade={...f.trade,state:"matched" as const,details:JSON.stringify({...f.data,payout:undefined,releaseConsent:undefined})};
  let ready!:()=>void,release!:()=>void,observing=false,closed=false;
  const signed=new Promise<void>(resolve=>{ready=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
  let finishPreview:((payout:typeof f.early)=>void)|undefined;
  const preSigned=outcome==="preview in flight"?new Promise<typeof f.early>(resolve=>{finishPreview=resolve;}):undefined;
  const approval=prepareBuyerApproval(f.wallet,f.buyer,f.buyerMember,trade,journal,{
    preSigned,
    observe:async()=>{observing=true;finishPreview?.(f.early);await held;if(outcome==="ineligible")throw new Error("ineligible");return 123;},
    destination:async()=>{assert.ok(observing);ready();return "fixture";},
    current:()=>{if(closed)throw new Error("session changed");},
  });
  await Promise.race([signed,approval]);
  assert.equal(journal.operations.size,0);
  assert.deepEqual(await localRecovery(account),[]);
  closed=outcome==="session changed";
  release();
  if(outcome==="verified"||preSigned){
    const {payout,expiry}=await approval;
    if(preSigned)assert.equal(payout,f.early);
    assert.equal(expiry,123);
    assert.ok(await recoveryRecord(account,`financial:${financialPSBT(payout.signedArkTx).id}:submit`));
  }else{
    await assert.rejects(approval,{message:outcome});
    assert.equal(journal.operations.size,0);
    assert.deepEqual(await localRecovery(account),[]);
  }
});

test("replacement approval retries reuse the signed payout for the exact renewed inputs",async()=>{
  const f=await tradeCryptoFixture(),account=crypto.randomUUID();
  try{
    const journal=new FinancialJournal(account,f.buyer.recovery);
    const old=await retainApproval(journal,f);
    await reportPaymentFixture(f);
    delete f.data.paymentReport;
    f.trade.state="funded";
    await renewEscrowFixture(f);
    const checks={observe:async()=>undefined,current:()=>{}};
    const {payout:first}=await prepareBuyerApproval(f.wallet,f.buyer,f.buyerMember,f.trade,journal,
      {...checks,destination:async()=>"fixture"});
    const id=financialPSBT(first.signedArkTx).id;
    const record=await recoveryRecord(account,`financial:${id}:submit`);
    assert.ok(record);
    assert.notEqual(id,old);
    const restored=new FinancialJournal(account,f.buyer.recovery,await localFinancialReservations(account,f.buyer.recovery));
    const {payout:retry}=await prepareBuyerApproval(f.wallet,f.buyer,f.buyerMember,{...f.trade,revision:"99"},restored,
      {...checks,preSigned:Promise.resolve(f.early),destination:async()=>assert.fail("retry should reuse the saved destination")});
    assert.deepEqual(retry,first);
    assert.equal((await recoveryRecord(account,`financial:${id}:submit`))?.event.id,record.event.id);
    assert.equal(restored.operations.size,2);
    assert.equal(restored.operations.get(old)?.status,"uncertain");
  }finally{f.close();}
});

test("only an observed renewed release retires a buyer approval for the proven previous inputs",async()=>{
  const f=await tradeCryptoFixture("seller"),account=crypto.randomUUID();
  try{
    let journal=new FinancialJournal(account,f.buyer.recovery);
    const old=await retainApproval(journal,f);
    const noDispatch={submitTx:async()=>assert.fail("recipient submitted"),finalizeTx:async()=>assert.fail("recipient finalized")};
    await assert.rejects(resumeFinancial(await journal.phase(old,"submit"),noDispatch,f.data.operator,async tx=>tx),/recipient approval/);
    // Same keys, trade, generation and amounts. These outpoints never renewed.
    const unrelated=structuredClone(f.trade),other=details(unrelated);
    other.locks[0].txid="ab".repeat(32);
    unrelated.details=JSON.stringify(other);
    const unknown=await retainApproval(journal,f,unrelated,await signPayout(f.wallet,f.buyer,f.buyerMember,unrelated));
    const {id}=await preparedRenewedReleaseFixture(f);
    await preparePeerPayout(f.wallet,f.buyerMember,f.trade,"fixture",journal);
    await assert.rejects(resumeFinancial(await journal.phase(id,"submit"),noDispatch,f.data.operator,async tx=>tx),/recipient approval/);
    await journal.reconcile(async()=>false);
    assert.equal(journal.operations.get(old)?.status,"uncertain");
    await assert.rejects(journal.prepare(old,{stage:"superseded",replacement:id}),/exact observed/);
    // Close after the receipt commits, before reconciliation can retire the
    // older approval. Unlock must find the exact settlement without a new read.
    assert.equal(await journal.observe(id,async(_,response)=>response.arkTxid===id),true);
    journal=new FinancialJournal(account,f.buyer.recovery,await localFinancialReservations(account,f.buyer.recovery));
    assert.equal(journal.operations.get(old)?.status,"uncertain");
    let observations=0;
    await journal.reconcile(async()=>{observations++;return false;});
    assert.equal(observations,0);
    assert.equal(journal.operations.get(id)?.status,"observed");
    assert.equal(journal.operations.get(old)?.status,"superseded");
    assert.equal(journal.operations.get(unknown)?.status,"uncertain");
    await assert.rejects(journal.prepare(unknown,{stage:"superseded",replacement:id}),/exact observed/);
    const finalPhase=await journal.saved(id,"finalize");
    assert.ok(finalPhase?.stage==="finalize");
    for(const target of [journal,new FinancialJournal(account,f.buyer.recovery)]){
      await assert.rejects(target.prepare(old,finalPhase),/superseded/);
      await assert.rejects(target.prepare(old,{stage:"observed",arkTxid:old}),/superseded/);
      assert.equal(await target.saved(old,"finalize"),undefined);
      assert.equal(await target.saved(old,"observed"),undefined);
    }
    const restored=await localFinancialReservations(account,f.buyer.recovery);
    assert.equal(restored.find(op=>op.id===old)?.status,"superseded");
    assert.equal(restored.find(op=>op.id===unknown)?.status,"uncertain");
    const rows=await localRecovery(account);
    const heads=()=>new Map(rows.map(row=>[row.entity,{...row,record:decodeRecovery(f.buyer.recovery,row.event,row.parts)}]));
    const missing=heads();
    missing.delete(`financial:${id}:observed`);
    assert.throws(()=>financialOperations(missing),/exact observed/);
    const unmarked=heads();
    delete (unmarked.get(`financial:${old}:submit`)!.record.payload as SubmitRecord).payment!.purpose;
    assert.throws(()=>financialOperations(unmarked),/exact observed/);
    for(const field of ["paymentReport","readinessProof","releaseConsent"] as const){
      const changed=heads();
      const snapshot=(changed.get(`financial:${id}:submit`)!.record.payload as SubmitRecord).payment!.snapshot;
      const d=details(snapshot);
      delete d[field];
      snapshot.details=JSON.stringify(d);
      assert.throws(()=>financialOperations(changed),/exact observed/,field);
    }
    const partial=heads(),final=partial.get(`financial:${id}:finalize`)!.record.payload;
    final.request={arkTxid:id,finalCheckpointTxs:(final.response as PendingTx).signedCheckpointTxs};
    assert.throws(()=>financialOperations(partial),/exact observed/);
  }finally{f.close();}
});

for(const [outcome,renewals] of [["release",2],["refund",2],["refund",0]] as const)
test(`observed cooperative ${outcome} settles buyer approvals ${renewals?"across two verified renewals":"without renewal"}`,async()=>{
  const f=await tradeCryptoFixture(),account=crypto.randomUUID();
  try{
    const journal=new FinancialJournal(account,f.buyer.recovery),d=f.data;
    const approvals=[await retainApproval(journal,f)];
    await reportPaymentFixture(f);
    // The buyer replaces the authorization before marking fiat sent.
    delete d.paymentReport;
    f.trade.state="funded";
    for(let i=0;i<renewals;i++){
      await renewEscrowFixture(f);
      f.early=await signPayout(f.wallet,f.buyer,f.buyerMember,f.trade);
      approvals.push(await retainApproval(journal,f));
      d.payout=f.early;
      f.trade.details=JSON.stringify(d);
    }
    if(outcome==="release"){
      f.trade.state="payment_sent";
      d.paymentReport=renewalConsent(f,"buyer","paid",{renewedRelease:renewedReleaseDigest(f.trade,d)});
      d.releaseConsent=renewalConsent(f,"seller","release",releaseApproval(f.early));
      f.trade.details=JSON.stringify(d);
    }else{
      d.outcome="refund";
      f.trade.state="refunding";
      f.trade.details=JSON.stringify(d);
      const template=payoutTemplate(f.wallet,f.trade);
      const payout={signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)};
      d.cancellation=renewalConsent(f,"seller","cancel",{previousState:"funded",payout});
      d.refundConsent=renewalConsent(f,"buyer","refund",{payout});
      f.trade.details=JSON.stringify(d);
      f.early=await signPayout(f.wallet,f.buyer,f.buyerMember,f.trade);
    }
    const {id}=await preparedPayoutFixture(f);
    if(outcome==="release")assert.equal(approvals.pop(),id);
    await preparePeerPayout(f.wallet,f.buyerMember,f.trade,"fixture",journal);
    await journal.reconcile(async()=>false);
    for(const prior of approvals)assert.equal(journal.operations.get(prior)?.status,"uncertain");
    await journal.reconcile(async(_,response)=>response.arkTxid===id);
    const restored=await localFinancialReservations(account,f.buyer.recovery);
    assert.equal(restored.find(op=>op.id===id)?.status,"observed");
    for(const prior of approvals)assert.equal(restored.find(op=>op.id===prior)?.status,"superseded");
    const rows=await localRecovery(account);
    const heads=()=>new Map(rows.map(row=>[row.entity,{...row,record:decodeRecovery(f.buyer.recovery,row.event,row.parts)}]));
    const changed=heads();
    const snapshot=(changed.get(`financial:${id}:submit`)!.record.payload as SubmitRecord).payment!.snapshot;
    snapshot.details=JSON.stringify({...details(snapshot),...renewals?{renewalHistory:[]}:{refundConsent:undefined}});
    assert.throws(()=>financialOperations(changed),/exact observed/);
    if(!renewals){
      const unmarked=heads();
      delete (unmarked.get(`financial:${approvals[0]}:submit`)!.record.payload as SubmitRecord).payment!.purpose;
      assert.throws(()=>financialOperations(unmarked),/exact observed/);
      const partial=heads(),final=partial.get(`financial:${id}:finalize`)!.record.payload;
      final.request={arkTxid:id,finalCheckpointTxs:(final.response as PendingTx).signedCheckpointTxs};
      assert.throws(()=>financialOperations(partial),/exact observed/);
    }
  }finally{f.close();}
});

for(const executor of ["buyer","seller"] as const)
test(`an early return by the ${executor} requires all settlement signatures to retire a buyer approval`,async()=>{
  const f=await earlyCancelFixture("buyer",executor,true),account=crypto.randomUUID();
  try{
    const journal=new FinancialJournal(account,f.buyer.recovery),member=f.buyerMember;
    const old=financialPSBT(f.early.signedArkTx).id;
    await journal.preparePayment(withholdCheckpoints(f.early),{destination:"fixture",
      member,snapshot:checkpointTrade(f.initial),pendingProof:f.early.pendingProof,checkpointTxs:f.early.checkpointTxs,purpose:"recipient-approval"});
    const owner=f[`${executor}Member`],plan=earlyReturnTrade(f.cancelled,owner.actor),released=details(plan).released!;
    const payout=await signPayout(f.wallet,f[executor],owner,plan,released),id=financialPSBT(payout.signedArkTx).id;
    await journal.preparePayment(withholdCheckpoints(payout),{destination:"fixture",
      member,snapshot:checkpointTrade(plan),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs,
        ...(executor==="seller"?{purpose:"recipient-approval" as const}:{})});
    const operatorSign=async(raw:string)=>psbtString(await f.operator.sign(financialPSBT(raw)));
    const response={arkTxid:id,finalArkTx:await operatorSign(payout.signedArkTx),signedCheckpointTxs:await Promise.all(payout.checkpointTxs.map(operatorSign))};
    await journal.prepare(id,{protocol:"arket.market.v1",stage:"finalize",request:{arkTxid:id,finalCheckpointTxs:response.signedCheckpointTxs},response});
    await journal.reconcile(async()=>true);
    assert.equal(journal.operations.get(old)?.status,"superseded");
    const rows=await localRecovery(account);
    const heads=new Map(rows.map(row=>[row.entity,{...row,record:decodeRecovery(f.buyer.recovery,row.event,row.parts)}]));
    heads.get(`financial:${id}:finalize`)!.record.payload.request={arkTxid:id,finalCheckpointTxs:await Promise.all(released.checkpointTxs.map(operatorSign))};
    assert.throws(()=>financialOperations(heads),/exact observed/);
  }finally{f.close();}
});

for(const executor of ["buyer","seller"] as const)
test(`an observed Ark ruling by the ${executor} settles an intermediate buyer approval`,async()=>{
  const f=await tradeCryptoFixture(),account=crypto.randomUUID();
  try{
    const journal=new FinancialJournal(account,f.buyer.recovery),d=f.data;
    await reportPaymentFixture(f);
    await renewEscrowFixture(f);
    const previous=await signPayout(f.wallet,f.buyer,f.buyerMember,f.trade);
    const prior=await retainApproval(journal,f,f.trade,previous);
    await renewEscrowFixture(f);
    d.statementDeadline=Math.floor(Date.now()/1000)+86400;
    d.dispute=renewalConsent(f,"buyer","dispute",{previousState:"payment_sent",generation:d.generation,locks:d.locks,
      refresh:await signDisputeRefresh(f.buyer,f.buyerMember,f.trade)});
    f.trade.state="disputed";
    const allocation=contributionRoles.map(role=>({role,buyerBps:5000,sellerBps:5000,arbiterBps:0}));
    const {approved}=await ruleFixture(f,allocation,executor,executor);
    f.trade.state="adjudicating";
    const {id,preparation}=await preparedPayoutFixture(f,false);
    if(executor==="seller")await preparePeerPayout(f.wallet,f.buyerMember,f.trade,"fixture",journal);
    else{
      const payout=await signPayout(f.wallet,f.buyer,f.buyerMember,f.trade,approved);
      await journal.preparePayment(withholdCheckpoints(payout),
        {destination:"fixture",member:f.buyerMember,snapshot:checkpointTrade(f.trade),
          pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs});
      await journal.prepare(id,{stage:"finalize",protocol:"arket.market.v1",request:{arkTxid:id,finalCheckpointTxs:preparation.checkpoints},
        response:preparation.response});
    }
    await assert.rejects(journal.prepare(prior,{stage:"superseded",replacement:id}),/exact observed/);
    await journal.reconcile(async(_,response)=>response.arkTxid===id);
    assert.equal(journal.operations.get(prior)?.status,"superseded");
    const restored=await localFinancialReservations(account,f.buyer.recovery);
    assert.equal(restored.find(op=>op.id===prior)?.status,"superseded");
    const rows=await localRecovery(account);
    const heads=()=>new Map(rows.map(row=>[row.entity,{...row,record:decodeRecovery(f.buyer.recovery,row.event,row.parts)}]));
    const invalid=heads();
    const snapshot=(invalid.get(`financial:${id}:submit`)!.record.payload as SubmitRecord).payment!.snapshot;
    snapshot.details=JSON.stringify({...details(snapshot),rulingSelection:undefined});
    assert.throws(()=>financialOperations(invalid),/exact observed/);
    const partial=heads();
    partial.get(`financial:${id}:finalize`)!.record.payload.request={arkTxid:id,finalCheckpointTxs:preparation.response.signedCheckpointTxs};
    assert.throws(()=>financialOperations(partial),/exact observed/);
  }finally{f.close();}
});

test("session timing retention performs no storage work and bounds concurrent spans",async()=>{
  const account=crypto.randomUUID(),operation=crypto.randomUUID(),other=crypto.randomUUID();
  const original=IDBDatabase.prototype.transaction;
  let transactions=0;
  IDBDatabase.prototype.transaction=function(...args:Parameters<IDBDatabase["transaction"]>){transactions++;return original.apply(this,args);};
  try{
    const started=performance.now();
    for(let i=0;i<64;i++)await measured(account,operation,"fixture span",async()=>{});
    console.info(JSON.stringify({fixture:"local timing retention",spans:64,transactions,elapsedMs:performance.now()-started,liveNetwork:false}));
    assert.equal(transactions,0,"optional timings perform no IndexedDB transactions");
    await measured(account,other,"unrelated",async()=>{});
    await Promise.all(Array.from({length:80},()=>measured(account,operation,"overlapping span",async()=>{})));
  }finally{IDBDatabase.prototype.transaction=original;}
  const samples=await recordedTimings(account,operation);
  assert.equal(samples.length,128);assert.ok(samples.every(x=>x.outcome==="completed"));
  assert.equal((await recordedTimings(account,other)).length,1);
});

test("ten diagnostic spans neither open storage nor delay accepted action results",async t=>{
 const account=crypto.randomUUID(),operation=crypto.randomUUID(),original=indexedDB.open;let opens=0,effects=0;
 indexedDB.open=function(){opens++;throw new Error("diagnostic storage held or failed");};
 try{
  for(let i=0;i<10;i++)assert.equal(await measured(account,operation,"no-op measurement",async()=>++effects),i+1);
  assert.equal(effects,10);assert.equal(opens,0);assert.equal((await recordedTimings(account,operation)).length,10);
  t.diagnostic(JSON.stringify({fixture:"10 optional diagnostic spans",indexedDBOpens:opens,strictTransactions:0,acceptedResults:effects,liveNetwork:false}));
 }finally{indexedDB.open=original;}
});

for(const cold of [false,true])test(`one authenticated phase read per step preserves mutable metadata: ${cold?'cold journal':'registered phase'}`,async t=>{
 const f=await fixture();try{
  const {value}=f;
  const owner=cold?new FinancialJournal(f.account,f.key):f.journal,before={...timings};
  const phase=await owner.phase(f.id,'submit');await owner.prepare(f.id,value,undefined,phase);
  const reads=timings.recoveryRecordReads-before.recoveryRecordReads,decodes=timings.recoveryDecodes-before.recoveryDecodes;
  assert.equal(reads,cold?2:1);assert.equal(decodes,1);
  const row=(await recoveryRecord(f.account,`financial:${f.id}:submit`))!;
  await retainRecoveryReplica(f.account,row.entity,row.event.id,[f.replicas.relays[0]],f.replicas.relays);
  await owner.attempt(phase.record!);
  const latest=(await recoveryRecord(f.account,row.entity))!;assert.deepEqual(latest.replicated,[f.replicas.relays[0]]);assert.equal(latest.dispatch?.state,'attempted');
  await assert.rejects(owner.attempt(phase.record!));assert.equal(f.sdk.calls.submit.length,0);
  t.diagnostic(JSON.stringify({fixture:'phase reuse',cold,reads,decodes,submissions:0}));
 }finally{await f.close();}
});

test('retained phase absence cannot replace a newly committed record or cross journals',async()=>{
 const f=await fixture({prepare:false});try{
  const phase=await f.journal.phase(f.id,'submit'),{value}=f;
  await f.journal.prepare(f.id,value);const exact=(await recoveryRecord(f.account,`financial:${f.id}:submit`))!.event.id;
  await assert.rejects(f.journal.prepare(f.id,value,undefined,phase),/changed before commit/);
  const other=new FinancialJournal(f.account,f.key);
  await assert.rejects(other.prepare(f.id,value,undefined,await f.journal.phase(f.id,'submit')),/another operation or session/);
  await assert.rejects(f.journal.prepare(f.id,value,()=>{throw Error('session changed');},phase),/session changed/);
  assert.equal((await recoveryRecord(f.account,`financial:${f.id}:submit`))!.event.id,exact);assert.equal(f.sdk.calls.submit.length,0);
 }finally{await f.close();}
});

test('changed exact event and aborted phase commit never reach the provider',async t=>{
 const f=await fixture({prepare:false});try{
  const put=IDBObjectStore.prototype.put;let fail=true;
  const mock=t.mock.method(IDBObjectStore.prototype,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){const request=put.apply(this,args);if(this.name==='records'&&fail){fail=false;this.transaction.abort();}return request;});
  const provider=journaledOffchainProvider(f.sdk.transport,f.journal,async()=>{},f.reconcile,f.observe);
  await assert.rejects(f.send(provider));assert.equal(f.sdk.calls.submit.length,0);mock.mock.restore();
  await f.journal.prepareFunding(f.sdk.request,f.sdk.funding);const phase=await f.journal.phase(f.id,'submit');
  const row=phase.record!,event=recoveryBundle(f.key,{domain:'arket.recovery.v2',network:'mutinynet',entity:row.entity,revision:1,parent:null,payload:{stage:'submit',request:f.sdk.request,protocol:'arket.market.v1'}}).event;
  await saveRecovery(f.account,{...row,event});await assert.rejects(f.journal.attempt(row));assert.equal(f.sdk.calls.submit.length,0);
 }finally{t.mock.restoreAll();await f.close();}
});

test('a response committed during preparation stays visible without another provider effect',async t=>{
 const f=await fixture();try{
  const accepted=await f.sdk.transport.submitTx(f.sdk.request.signedArkTx,f.sdk.request.checkpointTxs),prepare=f.journal.prepare.bind(f.journal);
  t.mock.method(f.journal,'prepare',async(...args:Parameters<typeof prepare>)=>{const record=await prepare(...args);await f.journal.saveResponse(f.id,accepted);return record;});
  const provider=journaledOffchainProvider(f.sdk.transport,f.journal,async()=>{},f.reconcile,f.observe);
  assert.deepEqual(await f.submit(provider),accepted);assert.equal(f.sdk.calls.submit.length,1);
 }finally{t.mock.restoreAll();await f.close();}
});

test('observed readiness authenticates its unchanged phase once without provider work',async t=>{
 const f=await fixture();try{
  const provider=journaledOffchainProvider(f.sdk.transport,f.journal,async()=>{},f.reconcile,f.observe),response=await f.submit(provider);await provider.finalizeTx(f.id,await f.finalCheckpoints(response));
  const before={...timings},effects=f.sdk.calls.submit.length+f.sdk.calls.finalize.length;
  assert.equal(await f.journal.observe(f.id,f.observe),true);
  const reads=timings.recoveryRecordReads-before.recoveryRecordReads,decodes=timings.recoveryDecodes-before.recoveryDecodes;
  t.diagnostic(JSON.stringify({fixture:'observed readiness',reads,decodes,newEffects:f.sdk.calls.submit.length+f.sdk.calls.finalize.length-effects}));
  assert.equal(reads,1);assert.equal(decodes,1);assert.equal(f.sdk.calls.submit.length+f.sdk.calls.finalize.length,effects);
 }finally{await f.close();}
});
