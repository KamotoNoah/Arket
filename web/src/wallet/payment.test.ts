import {financialPSBT} from "./psbt";
import {collectContracts} from "@arkade-os/sdk";
import {paymentAmount} from "../protocol";
import "fake-indexeddb/auto";
import {ProviderConfirmationRequired} from "./types";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { generateSecretKey } from "nostr-tools/pure";
import { Wallet, SingleKey, Transaction, RestArkProvider, RestIndexerProvider, CSVMultisigTapscript,
  InMemoryWalletRepository, InMemoryContractRepository, InMemoryIntentRepository, MnemonicIdentity, ArkAddress, OnchainWallet, ArkadeContractHandler,
  type VirtualCoin, type ArkProvider, type ArkadeInfo } from "@arkade-os/sdk";
import {registerLockupContract} from "@arkade-os/swap/protocol";
import {fixtureHtlc} from "../../test/lightning-fixture";
import {fixtureHtlcVersion} from "../../test/swap-record";
import { hex } from "../protocol";
import { arkOnly, arkSnapshot } from "./ark";
import { newPhrase } from "./keys";
import { installOwnedContract } from "./trade";
import { FinancialJournal, financialOperations, journaledOffchainProvider, finalizationObserved, resumeFinancial } from "./financial";
import {paymentRecipient,validatePayment,requireFreshInputs,type SelectedEligibility,type Payment} from "./payment";
// Retained ordinary payment records still validate on restore; this local
// builder constructs that shape for the machinery tests below. Production
// constructs no new ordinary records.
async function paymentConsent(wallet: import("@arkade-os/sdk").Wallet, request: Parameters<typeof validatePayment>[0], address: string, amount: string): Promise<Payment> {
  const operator = hex(wallet.operatorPubkey);
  const recipient = (await import("./destination")).paymentAddress(address,operator,wallet.network.hrp);
  const tx = (await import("./psbt")).financialPSBT(request.signedArkTx), output = tx.getOutput(0);
  if (!output.script || hex(output.script) !== hex(recipient.pkScript) || output.amount !== BigInt(Number(amount)))
    throw new Error("The SDK transaction differs from the exact approved recipient and amount.");
  const owned: number[] = [];
  const {collectContracts,OnchainWallet,P2A} = await import("@arkade-os/sdk");
  for (let vout = 0; vout < tx.outputsLength; vout++) {
    const output = tx.getOutput(vout);
    if (!output.script || hex(output.script) === hex(P2A.script)) continue;
    const [contract] = await collectContracts(wallet.contractRepository, {script:hex(output.script)});
    if (contract?.type === "default") owned.push(vout);
    if (contract?.type === ArkadeContractHandler.type && contract.metadata?.contractVersion === fixtureHtlcVersion) {
      const lockup=ArkadeContractHandler.createScript(contract.params);
      assert.equal(hex(lockup.pkScript),hex(output.script));
      assert.equal(lockup.args.minClaimSat,output.amount);
      assert.deepEqual(lockup.args.sender,await wallet.identity.xOnlyPublicKey());
      owned.push(vout);
    }
  }
  const destination = (await OnchainWallet.create(wallet.identity,"mutinynet",wallet.onchainProvider)).address;
  const payment = {destination,owned};
  validatePayment(request,payment);
  return payment;
}
import {paymentAddress} from "./destination";
import { prepareSavedOwnedExit, verifyExitGraph, requireExitCoverage, savedExitMaterials,readExitPackage } from "./exit";
import { RecoveryReplicas, recoveryHeads } from "./recovery";
import { queueRecovery, acknowledgeRecovery, localRecovery, recoveryRecord, recoveryDigest, saveRecovery } from "./recovery-store";

test("saved input observation checks exact eligibility without selecting its own reserved coins",async()=>{
  const {offchainFixture}=await import("../../test/offchain-fixture"),{selectedInputs}=await import("./psbt");
  const sdk=await offchainFixture(),inputs=selectedInputs(sdk.request);
  const original=inputs.map(input=>({txid:input.txid,vout:input.vout,script:input.script,value:Number(input.value),
    createdAt:new Date(),status:{confirmed:true},isPreconfirmed:false,isSpent:false,isSwept:false,isUnrolled:false})) as VirtualCoin[];
  let coins=original,reads=0,paginated=false;
  const wallet={getSpendableVtxos:()=>{throw new Error("This operation's reservation is excluded from generic selection.");},
    indexerProvider:{getVtxos:async(query:unknown)=>{
      reads++;assert.deepEqual(query,{outpoints:inputs.map(({txid,vout})=>({txid,vout}))});
      return {vtxos:coins,...(paginated?{page:{current:0,total:1}}:{})};
    }}} as unknown as Wallet;
  await requireFreshInputs(wallet,sdk.request);
  for(const patch of [{isSpent:true},{isSwept:true},{script:"5120"+"00".repeat(32)},{value:1}]){
    coins=original.map(coin=>({...coin,...patch}));
    await assert.rejects(requireFreshInputs(wallet,sdk.request),/not currently eligible/);
  }
  for(const invalid of [[],[...original,...original]]){
    coins=invalid;await assert.rejects(requireFreshInputs(wallet,sdk.request),/incomplete or duplicated/);
  }
  coins=original;paginated=true;
  await assert.rejects(requireFreshInputs(wallet,sdk.request),/incomplete or duplicated/);
  assert.equal(reads,8);
});
import { relayFixture } from "../../test/relay-fixture";
import { arkFixtureInfo } from "../../test/ark-fixture";
import { encodePSBT, decodePSBT } from "../../test/offchain-fixture";

const runtimeURL=new URL("../../public/wasm_exec.js",import.meta.url).href;
await import(runtimeURL);
const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
const go=new runtime.Go();
void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);

async function fixture(outgoingLightning=false) {
  const operator=SingleKey.fromRandomBytes(),operatorKey=hex(await operator.xOnlyPublicKey());
  const raw={...arkFixtureInfo(),signerPubkey:"02"+operatorKey,forfeitPubkey:"02"+operatorKey,
    checkpointTapscript:hex(CSVMultisigTapscript.encode({pubkeys:[await operator.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}).script)};
  const fetch=globalThis.fetch;
  let info:ArkadeInfo;
  try {globalThis.fetch=async()=>Response.json(raw);info=await new RestArkProvider("https://fixture.invalid").getInfo();}
  finally {globalThis.fetch=fetch;}
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
  const key=generateSecretKey(),account=crypto.randomUUID(),journal=new FinancialJournal(account,key,replicas);
  const coins:VirtualCoin[]=[],pending=new Map<string,Awaited<ReturnType<ArkProvider["submitTx"]>>>();
  const calls={submit:0,finalize:0,pending:0,observations:0,graph:0,pendingHold:false};
  let submitted:Awaited<ReturnType<ArkProvider["submitTx"]>>|undefined;
  let lostSubmit=false,lostFinalize=false,eligible=true,available=true,failFinalBackup=false;
  class Indexer extends RestIndexerProvider {
    override async getVtxos(filter:Parameters<RestIndexerProvider["getVtxos"]>[0]) {
      if(filter?.outpoints) calls.observations++;
      return {vtxos:available ? coins.filter(coin=>filter?.scripts?.includes(coin.script) ||
        filter?.outpoints?.some(point=>point.txid===coin.txid && point.vout===coin.vout)) : []};
    }
    override async subscribeForScripts(){return "fixture";}
    override async unsubscribeForScripts(){}
    override async *getSubscription(_id:string,signal:AbortSignal){
      if(!signal.aborted) await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));
    }
    override async getVtxoChain():Promise<never>{calls.graph++;throw new Error("no post-finalization graph lookup");}
    override async getVirtualTxs():Promise<never>{calls.graph++;throw new Error("no post-finalization virtual lookup");}
  }
  const indexer=new Indexer("https://fixture.invalid");
  let root:Transaction;
  const transport={
    async submitTx(tx:string,cps:string[]) {
      calls.submit++;
      const ark=await operator.sign(decodePSBT(tx));
      const response={arkTxid:ark.id,finalArkTx:encodePSBT(ark),
        signedCheckpointTxs:await Promise.all(cps.map(async cp=>encodePSBT(await operator.sign(decodePSBT(cp)))))};
      pending.set(ark.id,response);submitted=response;
      if(failFinalBackup) b.rejectWrites=true;
      if(lostSubmit) throw new Error("fixture lost submit response");
      return response;
    },
    async finalizeTx(id:string) {
      calls.finalize++;
      const tx=decodePSBT(pending.get(id)!.finalArkTx);
      for(const coin of coins) if(coin.txid===root.id) coin.isSpent=true;
      for(let vout=0;vout<tx.outputsLength;vout++) {
        const output=tx.getOutput(vout);
        if(output.amount && output.amount>=330n) coins.push({txid:id,vout,value:Number(output.amount),script:hex(output.script!),
          createdAt:new Date(),isUnrolled:false,isSpent:false,isPreconfirmed:true,status:{confirmed:false}});
      }
      pending.delete(id);
      if(lostFinalize) throw new Error("fixture lost finalize response");
    },
  };
  let sender:Wallet;
  const observe=(request:Parameters<typeof finalizationObserved>[1],response:Parameters<typeof finalizationObserved>[2])=>
    finalizationObserved(indexer,request,response,operatorKey);
  let selection:SelectedEligibility|undefined;
  const wrapped=journaledOffchainProvider(transport,journal,async(id,stage,submit)=>{
    if(!eligible) throw new Error("fixture stale device or input");
    assert.equal(financialPSBT(submit.request.signedArkTx).id,id);
    if(stage==="submit") {
      if(selection) calls.pendingHold=(await sender.getSpendableVtxos({requireSynced:true})).length===0;
      await requireFreshInputs(sender,submit.request,selection);
    }
    await requireExitCoverage(account,key,submit.request,submit.payment!.destination);
  },async id=>{calls.pending++;return pending.get(id);},observe,undefined,
  async(coin,transactions,roots,destination)=>{
    const [contract]=outgoingLightning?await collectContracts(sender.contractRepository,{script:coin.script}):[];
    const refund=contract?.type===ArkadeContractHandler.type&&contract.metadata?.contractVersion===fixtureHtlcVersion
      ?{identity:sender.identity,params:contract.params}:undefined;
    return prepareSavedOwnedExit(sender,coin,transactions,roots,destination,refund);
  });
  let recipientAddress="",amount="10000";
  class Provider extends RestArkProvider {
    override async getInfo(){return info;}
    override async submitTx(tx:string,cps:string[]) {
      const request={signedArkTx:tx,checkpointTxs:cps};
      await journal.preparePayment(request,await paymentConsent(sender,request,recipientAddress,amount));
      return wrapped.submitTx(tx,cps);
    }
    override async finalizeTx(id:string,cps:string[]){await wrapped.finalizeTx(id,cps);}
  }
  const provider=new Provider("https://fixture.invalid");
  const storage=()=>({walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryIntentRepository()});
  const wallets:Wallet[]=[];
  try {
  sender=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:MnemonicIdentity.fromMnemonic(newPhrase(),{isMainnet:false}),walletMode:"hd",storage:storage(),settlementConfig:false,arkProvider:provider,indexerProvider:indexer,onchainProvider:arkOnly});wallets.push(sender);
  const receiver=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:MnemonicIdentity.fromMnemonic(newPhrase(),{isMainnet:false}),walletMode:"hd",storage:storage(),settlementConfig:false,arkProvider:provider,indexerProvider:indexer,onchainProvider:arkOnly});wallets.push(receiver);
  recipientAddress=await receiver.getAddress();
  if(outgoingLightning) {
    const script=fixtureHtlc({sender:await sender.identity.xOnlyPublicKey(),receiver:await receiver.identity.xOnlyPublicKey(),
      operatorKey:await operator.xOnlyPublicKey(),paymentHash:"01".repeat(32),amount:Number(amount),
      senderPkScript:ArkAddress.decode(await sender.getAddress()).pkScript,
      receiverPkScript:ArkAddress.decode(recipientAddress).pkScript,
      exitDelay:Number(info.unilateralExitDelay),refundLocktime:Math.floor(Date.now()/1000)+3600});
    recipientAddress=script.address("tark",await operator.xOnlyPublicKey()).encode();
    await registerLockupContract(await sender.getContractManager(),script,recipientAddress);
  }
  root=new Transaction({version:2});root.addInput({txid:"01".repeat(32),index:0});
  // Spend a separately allocated HD address, rather than only index zero.
  const [allocated]=await sender.getNewAddresses({forceNew:true});
  root.addOutput({script:ArkAddress.decode(allocated.address).pkScript,amount:42000n});
  const coin:VirtualCoin={txid:root.id,vout:0,value:42000,script:hex(root.getOutput(0).script!),
    createdAt:new Date(),isUnrolled:false,isSpent:false,isPreconfirmed:false,status:{confirmed:true}};
  coins.push(coin);await sender.getSpendableVtxos({requireSynced:true});
  const destination=(await OnchainWallet.create(sender.identity,"mutinynet",arkOnly)).address;
  const material=await prepareSavedOwnedExit(sender,coin,new Map(),{[root.id]:root.hex},destination);
  await verifyExitGraph(material);
  const saved=await queueRecovery(account,key,`exit:${root.id}:0`,material);
  await replicas.checkpoint(saved.event);await acknowledgeRecovery(account,saved.entity,saved.event.id);
  return {a,b,replicas,key,account,journal,sender,receiver,provider,wrapped,transport,calls,coins,root,indexer,observe,
    address:recipientAddress,destination,material,
    async send(){selection={coins:await sender.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0}),until:Date.now()+30000};
      try {return await sender.send({address:recipientAddress,amount:Number(amount)});}finally{selection=undefined;}},
    setLostSubmit(value:boolean){lostSubmit=value;},setLostFinalize(value:boolean){lostFinalize=value;},
    setEligible(value:boolean){eligible=value;},setAvailable(value:boolean){available=value;},
    setFailFinalBackup(value:boolean){failFinalBackup=value;},
    response:()=>submitted!,
    async close(){await sender.dispose();await receiver.dispose();replicas.close();await a.close();await b.close();key.fill(0);},
  };
  } catch(error) {
    for(const wallet of wallets) await wallet.dispose();
    replicas.close();await a.close();await b.close();key.fill(0);throw error;
  }
}

test("public SDK ordinary send selects inputs, backs up owned change before finalize and delivers exact sats",async t=>{
  const f=await fixture(),fetch=globalThis.fetch;let network=0;
  globalThis.fetch=async()=>{network++;throw new Error("routine payment must stay off-chain");};
  try {
    const waits:number[]=[],checkpoint=f.journal.checkpoint.bind(f.journal);
    t.mock.method(f.journal,"checkpoint",async(record:Awaited<ReturnType<FinancialJournal["prepare"]>>)=>{
      const started=performance.now();await checkpoint(record);waits.push(performance.now()-started);
    });
    const finalize=f.transport.finalizeTx;
    t.mock.method(f.transport,"finalizeTx",async(id:string)=>{
      const record=(await recoveryRecord(f.account,`financial:${id}:finalize`))!;
      assert.equal(record.pending,0);assert.ok(f.a.records.has(record.event.id) && f.b.records.has(record.event.id));
      const final=await f.journal.saved(id,"finalize");assert.equal(final?.stage,"finalize");
      if(final?.stage!=="finalize") throw new Error("missing final");
      assert.equal(final.exits?.[0].kind,"exit");await finalize(id);
    });
    const started=performance.now(),id=await f.send();
    const submit=await f.journal.saved(id,"submit"),final=await f.journal.saved(id,"finalize");
    assert.equal(submit?.stage,"submit");assert.equal(final?.stage,"finalize");
    if(submit?.stage!=="submit" || final?.stage!=="finalize") throw new Error("missing operation");
    assert.deepEqual(paymentRecipient(submit.request,hex(f.sender.operatorPubkey)),{address:f.address,amount:"10000"});
    assert.deepEqual(submit.payment?.owned,[1]);assert.equal(final.exits?.length,1);
    await verifyExitGraph(final.exits![0]);
    const received=await f.receiver.getSpendableVtxos({requireSynced:true});
    assert.equal(received.reduce((sum,coin)=>sum+coin.value,0),10000);
    const change=await f.sender.getSpendableVtxos({requireSynced:true});
    assert.equal(change.reduce((sum,coin)=>sum+coin.value,0),32000);
    assert.equal(f.calls.submit,1);assert.equal(f.calls.finalize,1);assert.equal(f.calls.pending,0);
    assert.equal(f.calls.graph,0);assert.equal(network,0);
    assert.equal(f.calls.pendingHold,true);
    assert.equal(f.a.writes.length,3);assert.equal(f.b.writes.length,3); // input + two barriers
    assert.equal((await f.journal.saved(id,"observed"))?.stage,"observed");
    t.diagnostic(JSON.stringify({fixture:"SDK ordinary wallet send/receive",samples:1,elapsedMs:+(performance.now()-started).toFixed(2),
      checkpointWaitsMs:waits.map(ms=>+ms.toFixed(2)),sentSats:10000,changeSats:32000,
      criticalPathPublications:4,criticalPathReadbacks:4,bitcoinRequests:network,indexerGraphRequests:f.calls.graph}));
  } finally {globalThis.fetch=fetch;await f.close();}
});

test("payment validation refuses other operators/networks, fractional or subdust values, altered recipients and unowned change",async()=>{
  const f=await fixture();
  try {
    const operator=hex(f.sender.operatorPubkey),decoded=ArkAddress.decode(f.address);
    const wrongOperator=await SingleKey.fromRandomBytes().xOnlyPublicKey();
    assert.throws(()=>paymentAddress(new ArkAddress(wrongOperator,decoded.vtxoTaprootKey,"tark").encode(),operator,"tark"));
    assert.throws(()=>paymentAddress(new ArkAddress(decoded.serverPubKey,decoded.vtxoTaprootKey,"ark").encode(),operator,"tark"));
    for(const value of ["0","329","1.1","1e3","-1","9007199254740992"]) assert.throws(()=>paymentAmount(value));
    const id=await f.send(),saved=await f.journal.saved(id,"submit");
    if(saved?.stage!=="submit") throw new Error("missing submit");
    await assert.rejects(paymentConsent(f.sender,saved.request,f.address,"10001"),/approved recipient/);
    await assert.rejects(paymentConsent(f.sender,saved.request,await f.sender.getAddress(),"10000"),/approved recipient/);
    assert.throws(()=>validatePayment(saved.request,{...saved.payment!,owned:[]}),/unowned change/);
    assert.throws(()=>validatePayment(saved.request,{...saved.payment!,owned:[1,1]}),/bindings/);
    const foreign={...saved.payment!,route:"unrecognized"};
    assert.throws(()=>validatePayment(saved.request,foreign),/unsupported instructions/);
    const changed=decodePSBT(saved.request.signedArkTx);changed.updateOutput(1,{amount:31999n},true);
    assert.throws(()=>validatePayment({...saved.request,signedArkTx:encodePSBT(changed)},saved.payment!),/zero Ark fee/);
  } finally {await f.close();}
});

test("expired SDK selection and missing input coverage stop before financial effects",async()=>{
  const f=await fixture();
  try {
    f.setEligible(false);
    await assert.rejects(f.send(),/stale device/);
    assert.equal(f.calls.submit,0);assert.equal(f.calls.finalize,0);
    const [operation]=[...f.journal.operations.values()],saved=await f.journal.saved(operation.id,"submit");
    if(saved?.stage!=="submit") throw new Error("missing submit");
    await assert.rejects(requireFreshInputs(f.sender,saved.request,{coins:[],until:Date.now()-1}),/expired/);
    const empty=new FinancialJournal(crypto.randomUUID(),f.key,f.replicas);
    await assert.rejects(empty.preparePayment(saved.request,saved.payment!),/coverage is missing/);
    f.setEligible(true);
    await resumeFinancial(f.journal,f.wrapped,operation.id,hex(f.sender.operatorPubkey),async(tx,script)=>{
      const [contract]=await collectContracts(f.sender.contractRepository, {script});
      const signer=await f.sender.signerForDescriptor(contract.metadata!.signingDescriptor as string);return signer.sign(tx,[0]);
    });
    assert.equal(f.calls.submit,1);assert.equal(f.calls.finalize,1);
  } finally {await f.close();}
});

test("failed finalize backup audits and resumes the same signed change package without another SDK send",async()=>{
  const f=await fixture();
  try {
    f.setFailFinalBackup(true);await assert.rejects(f.send());
    assert.equal(f.calls.submit,1);assert.equal(f.calls.finalize,0);
    const id=f.response().arkTxid,before=(await recoveryRecord(f.account,`financial:${id}:finalize`))!;
    f.b.rejectWrites=false;f.setFailFinalBackup(false);
    const heads=await f.replicas.restore(f.key,(await localRecovery(f.account)).map(record=>record.event),async heads=>{
      financialOperations(heads);for(const exit of savedExitMaterials(heads)) await verifyExitGraph(exit);
    });
    for(const [entity,{record,event}] of heads) await saveRecovery(f.account,{entity,event,digest:recoveryDigest(record.payload),pending:0});
    await resumeFinancial(f.journal,f.wrapped,id,hex(f.sender.operatorPubkey),async()=>{throw new Error("must reuse saved checkpoints");});
    const after=(await recoveryRecord(f.account,before.entity))!;
    assert.equal(after.event.id,before.event.id);assert.equal(after.event.content,before.event.content);
    assert.equal(f.calls.submit,1);assert.equal(f.calls.finalize,1);assert.equal(f.calls.graph,0);
    const exports=savedExitMaterials(await f.replicas.read(f.key));
    assert.ok(exports.some(exit=>exit.outpoint===`${id}:1`));
  } finally {await f.close();}
});

for(const interruption of ["submit","finalize"] as const) test(`phrase-only payment recovery after lost ${interruption} reply preserves exact intent`,async()=>{
  const f=await fixture();
  try {
    if(interruption==="submit") f.setLostSubmit(true);else f.setLostFinalize(true);
    await assert.rejects(f.send(),/lost/);
    const id=f.response().arkTxid,heads=recoveryHeads(f.key,[...f.a.records.values()]),account=crypto.randomUUID();
    for(const [entity,{record,event}] of heads) await saveRecovery(account,{entity,event,digest:recoveryDigest(record.payload),pending:0});
    const journal=new FinancialJournal(account,f.key,f.replicas,financialOperations(heads));
    const restored=journaledOffchainProvider({
      async submitTx(){throw new Error("must not repeat submit");},async finalizeTx(txid){
        f.setLostFinalize(false);await f.transport.finalizeTx(txid);
      }},journal,async()=>{},async()=>f.response(),f.observe,undefined,
      (coin,transactions,roots,destination)=>prepareSavedOwnedExit(f.sender,coin,transactions,roots,destination));
    const sign=async(tx:Transaction,script:string)=>{
      const [contract]=await collectContracts(f.sender.contractRepository, {script});
      const signer=await f.sender.signerForDescriptor(contract.metadata!.signingDescriptor as string);return signer.sign(tx,[0]);
    };
    if(interruption==="finalize") {
      f.setAvailable(false);
      await assert.rejects(resumeFinancial(journal,restored,id,hex(f.sender.operatorPubkey),sign),ProviderConfirmationRequired);
      assert.equal(f.calls.finalize,1);f.setAvailable(true);
    }
    await resumeFinancial(journal,restored,id,hex(f.sender.operatorPubkey),sign);
    assert.equal(f.calls.submit,1);assert.equal(f.calls.finalize,1);
    assert.equal((await journal.saved(id,"observed"))?.stage,"observed");
  } finally {await f.close();}
});

test("outgoing Lightning funding backs up an independently signed sender refund and change before finalize",async()=>{
 const f=await fixture(true);
 try {
  const id=await f.send(),saved=await f.journal.saved(id,"finalize");
  if(saved?.stage!=="finalize")throw new Error("missing finalization");
  assert.equal(saved.exits?.length,2,"refund lockup and ordinary change both have exits");
  assert.equal(saved.exits![0].outpoint,`${id}:0`);
  assert.equal(readExitPackage(saved.exits![0]).vtxos[0].path,`${fixtureHtlcVersion}:unilateral`);
  for(const material of saved.exits!)await verifyExitGraph(material);
  const final=await recoveryRecord(f.account,`financial:${id}:finalize`);
  assert.ok(f.a.records.has(final!.event.id) && f.b.records.has(final!.event.id));
  const spendable=await f.sender.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});
  assert.ok(spendable.every(c=>c.txid!==id || c.vout!==0),"HTLC stays out of ordinary selection");
 }finally{await f.close();}
});

test("public SDK restores an unpaid HD output from its authenticated locator, rejects foreign bindings and advances allocation without scans",async()=>{
  const f=await fixture();let reopened:Wallet|undefined;
  const fetch=globalThis.fetch;let requests=0;
  try{
    const [allocated]=await f.sender.getNewAddresses({forceNew:true});
    const script=hex(ArkAddress.decode(allocated.address).pkScript);
    const [contract]=await collectContracts(f.sender.contractRepository, {script});
    const saved={address:allocated.address,descriptor:contract.metadata!.signingDescriptor as string,params:contract.params};
    globalThis.fetch=async()=>{requests++;throw new Error("HD locator recovery must not scan Bitcoin or Ark");};
    reopened=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:f.sender.identity,walletMode:"hd",settlementConfig:false,arkProvider:f.provider,indexerProvider:f.indexer,onchainProvider:arkOnly,
      storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryIntentRepository()}});
    await assert.rejects(installOwnedContract(f.receiver,saved));
    await assert.rejects(installOwnedContract(reopened,{...saved,address:await f.receiver.getAddress()}));
    // Discovery can already have installed the exact script without its locator.
    await (await reopened.getContractManager()).createContract({
      type:"default",params:saved.params,script,address:saved.address,metadata:{kept:true},
    });
    await installOwnedContract(reopened,saved);
    const [restored]=await collectContracts(reopened.contractRepository, {script});
    assert.deepEqual(restored.metadata,{kept:true,signingDescriptor:saved.descriptor});
    assert.deepEqual(restored.params,saved.params);
    const signer=await reopened.signerForDescriptor(saved.descriptor),original=await f.sender.signerForDescriptor(saved.descriptor);
    assert.equal(hex(await signer.xOnlyPublicKey()),hex(await original.xOnlyPublicKey()));
    const [next]=await reopened.getNewAddresses({forceNew:true});
    assert.notEqual(next.address,saved.address);assert.equal(requests,0);
  }finally{globalThis.fetch=fetch;await reopened?.dispose();await f.close();}
});


test("Ark-only balance matches public SDK available and recoverable buckets, not its total headline",async t=>{
  const f=await fixture();
  try{
    const ordinary=f.coins[0];
    f.coins.push({...ordinary,txid:"12".repeat(32),value:17000,isSwept:true,isPreconfirmed:false});
    f.coins.push({...ordinary,txid:"13".repeat(32),value:9000,isSpent:true,isPreconfirmed:false});
    await f.sender.getSpendableVtxos({withRecoverable:true,requireSynced:true,maxSyncAgeMs:0});
    // Isolate the SDK's balance arithmetic from the Bitcoin provider: routine
    // Arket snapshots must not invoke this combined Ark+boarding API.
    let boardingReads=0;
    t.mock.method(f.sender,"getBoardingUtxos",async()=>{boardingReads++;return [];});
    const reference=await f.sender.getBalance();
    assert.equal(boardingReads,1);
    const snapshot=await arkSnapshot(f.sender);
    assert.equal(boardingReads,1);
    assert.equal(Number(snapshot.availableSats),reference.available);
    assert.equal(Number(snapshot.recoverableSats),reference.recoverable);
    assert.equal(reference.total,59000);
    assert.equal(reference.available,42000);
    assert.equal(reference.recoverable,17000);
    assert.equal(f.calls.submit,0);assert.equal(f.calls.finalize,0);
  }finally{await f.close();}
});
