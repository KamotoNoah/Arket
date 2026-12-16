import {test,type TestContext} from "node:test";
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import {Wallet,RestArkProvider,RestIndexerProvider,InMemoryWalletRepository,InMemoryContractRepository,InMemoryIntentRepository,HDDescriptorProvider,DelegateContractHandler,DelegateVtxo,Transaction,collectIntents,verifyTapscriptSignatures,deriveDescriptorLeafPubKey,type ArkadeInfo,type ArkIntent,type DelegateProvider} from "@arkade-os/sdk";
import {arkOnly} from "./ark";
import {deriveKeys,newPhrase} from "./keys";
import {offchainFixture} from "../../test/offchain-fixture";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {resolveDescriptorSigner} from "@arkade-os/sdk";
import {hex} from "../protocol";
import {InputExclusions,assertSdkOutpointsUnlocked} from "./input-exclusions";

async function fixture(t:TestContext){
  const phrase=newPhrase(),keys=deriveKeys(phrase),descriptors=await HDDescriptorProvider.create(keys.bitcoin,new InMemoryWalletRepository());
  const descriptor=descriptors.materializeDescriptorAt(3),signer=await resolveDescriptorSigner(descriptor,keys.bitcoin,descriptors);
  const sdk=await offchainFixture(undefined,false,true,signer,true),script=hex(sdk.script.pkScript),delegateScript=sdk.script as DelegateVtxo.Script;
  const coin={txid:sdk.root.id,vout:0,contractScript:script,script,tapTree:sdk.script.encode(),forfeitTapLeafScript:sdk.inputs[0].tapLeafScript,proofTapLeafScript:sdk.inputs[0].tapLeafScript,
    value:150000,createdAt:new Date(),expiresAt:new Date(Date.now()+7*86400000),status:{confirmed:true},isSpent:false,isUnrolled:false,virtualStatus:{state:"settled" as const}};
  const info={...arkFixtureInfo(),sessionDuration:10n,dust:330n,unilateralExitDelay:86016n,signerPubkey:"02"+hex(sdk.operatorKey)} as unknown as ArkadeInfo;
  const metrics={arkInfo:0,delegateInfo:0,intentReads:0,intentRows:0};
  let fee="0",fail=false,acceptedWriteFails=false,allow=true;
  let afterSave:()=>void=()=>{};
  const calls:{proof:string;message:string;forfeits:string[];replace?:boolean}[]=[];
  const store=new InMemoryIntentRepository(),blocked:{txid:string;vout:number}[]=[];
  const repository=new InputExclusions(()=>({operations:[],reservations:{inputs:blocked}})).share(new Proxy(store,{get(target,name){
    if(name==="getBatchRegistrationsPage")return async(...args:Parameters<typeof store.getBatchRegistrationsPage>)=>{metrics.intentReads++;const page=await target.getBatchRegistrationsPage(...args);metrics.intentRows+=page.items.length;return page;};
    if(name==="saveBatchRegistration")return async(record:ArkIntent)=>{
      if(fail||acceptedWriteFails&&record.state==="delegation_scheduled")throw new Error("fixture storage unavailable");
      await target.saveBatchRegistration(record);afterSave();
    };
    const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
  }}));
  const storage={walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:repository};
  let transport:()=>Promise<void>=async()=>{};
  const delegate:DelegateProvider={getDelegateInfo:async()=>{metrics.delegateInfo++;return {pubkey:"02"+hex(delegateScript.options.delegatePubKey),fee,delegateAddress:sdk.script.address("tark",sdk.operatorKey).encode()};},
    async delegate(intent,forfeits,options){calls.push({proof:intent.proof,message:JSON.stringify(intent.message),forfeits:[...forfeits],replace:options?.rejectReplace});await transport();}};
  const provider=new class extends RestArkProvider{override async getInfo(){metrics.arkInfo++;return info;}}("https://fixture.invalid");
  const indexer=new class extends RestIndexerProvider{override async getVtxos(filter?:{scripts?:string[];outpoints?:{txid:string;vout:number}[]}){return {vtxos:!filter?.scripts||filter.scripts.includes(script)?[coin]:[]};} override async subscribeForScripts(){return "fixture";}override async unsubscribeForScripts(){}override async *getSubscription(){}}("https://fixture.invalid");
  let wallet:Wallet;
  async function open(){
    wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:deriveKeys(phrase).bitcoin,walletMode:"hd",settlementConfig:false,delegateProvider:delegate,arkProvider:provider,indexerProvider:indexer,onchainProvider:{...arkOnly,getCoins:async()=>[]},storage});
    await (await wallet.getContractManager()).createContract({type:"delegate",script,address:sdk.script.address("tark",sdk.operatorKey).encode(),params:DelegateContractHandler.serializeParams(delegateScript.options),metadata:{signingDescriptor:descriptor}});
    (await wallet.getDelegateManager())!.setPolicy!(async()=>{if(!allow)throw new Error("fixture session or reservation admission paused");});
    return wallet;
  }
  await open();
  t.after(async()=>{await wallet.dispose();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);});
  return {coin,calls,store,repository,blocked,descriptor,metrics,get wallet(){return wallet;},get manager(){return wallet.getDelegateManager();},
    set fee(value:string){fee=value;},set fail(value:boolean){fail=value;},set acceptedWriteFails(value:boolean){acceptedWriteFails=value;},set allow(value:boolean){allow=value;},
    set transport(value:()=>Promise<void>){transport=value;},set afterSave(value:()=>void){afterSave=value;},
    async reopen(){await wallet.dispose();return open();},
    async fresh(){return Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:deriveKeys(phrase).bitcoin,walletMode:"hd",settlementConfig:false,delegateProvider:delegate,arkProvider:provider,indexerProvider:indexer,
      onchainProvider:{...arkOnly,getCoins:async()=>[]},storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryIntentRepository()}});},async send(){return (await wallet.getDelegateManager())!.delegate([coin],await wallet.getAddress());}};
}

test("SDK delegation retains exact HD authorization before transport and does not lock acknowledged renewals",async t=>{
  const f=await fixture(t);
  f.transport=async()=>{const [saved]=await collectIntents(f.store);assert.equal(saved.state,"delegation_pending");assert.equal(saved.registerProof,f.calls[0].proof);assert.deepEqual(saved.partialForfeits,f.calls[0].forfeits);assert.deepEqual(await f.repository.getLockedVtxoOutpoints(),[{txid:f.coin.txid,vout:0}]);assert.equal(f.wallet.isTransactionBusy(),false,"network transport must not own the wallet lock");};
  const result=await f.send();assert.equal(result.failed.length,0,String(result.failed[0]?.error));assert.equal(f.calls.length,1);assert.equal(f.calls[0].replace,false);
  const [saved]=await collectIntents(f.store);assert.equal(saved.state,"delegation_scheduled");assert.deepEqual(await f.repository.getLockedVtxoOutpoints(),[]);
  const proof=Transaction.fromPSBT(Buffer.from(saved.registerProof,"base64"));assert.equal(proof.getOutput(0).amount,150000n);verifyTapscriptSignatures(proof,1,[hex(deriveDescriptorLeafPubKey(f.descriptor))],[],[1]);
  await f.send();assert.equal(f.calls.length,1,"unchanged hints must not disclose another authorization");
});

for(const mode of ["lost reply","failed acknowledgement persistence"] as const)test(`SDK delegation ${mode} resumes exact bytes with a new signer`,async t=>{
  const f=await fixture(t);f.acceptedWriteFails=mode==="failed acknowledgement persistence";
  f.transport=async()=>{if(mode==="lost reply")throw new Error("fixture lost reply");};
  const first=await f.send();assert.equal(first.failed.length,1);const [before]=await collectIntents(f.store);assert.equal(before.state,"delegation_pending");
  await assert.rejects(assertSdkOutpointsUnlocked([f.coin],f.repository),/reserved/);
  await f.reopen();f.acceptedWriteFails=false;f.transport=async()=>{};
  await f.send();assert.equal(f.calls.length,2);assert.deepEqual(f.calls[1],f.calls[0]);assert.equal((await collectIntents(f.store))[0].state,"delegation_scheduled");
});

test("pending renewal pages retain primary-key order across the indexed first page and continuation",async t=>{
  const {IndexedDBIntentRepository}=await import("@arkade-os/sdk");
  const f=await fixture(t);await f.send();
  const [intent]=await collectIntents(f.store);
  const repo=new IndexedDBIntentRepository(crypto.randomUUID());
  t.after(()=>repo[Symbol.asyncDispose]());
  for(const [id,state] of [["c","delegation_pending"],["a","delegation_pending"],["b","delegation_scheduled"]] as const)
    await repo.saveBatchRegistration({...intent,proofTxId:id,state});
  const filter={states:["delegation_pending" as const]};
  const first=await repo.getBatchRegistrationsPage(filter,{limit:1});
  assert.deepEqual(first.items.map(row=>row.proofTxId),["a"]);
  assert.equal(first.nextCursor,"a");
  const next=await repo.getBatchRegistrationsPage(filter,{limit:1,after:first.nextCursor});
  assert.deepEqual(next.items.map(row=>row.proofTxId),["c"]);
});

test("SDK delegation storage failure permits zero external submissions",async t=>{
  const f=await fixture(t);f.fail=true;const result=await f.send();assert.equal(result.failed.length,1);assert.equal(f.calls.length,0);assert.deepEqual(await collectIntents(f.store),[]);
});

test("SDK delegation preserves shared trade and swap reservations",async t=>{
  const f=await fixture(t);f.blocked.push({txid:f.coin.txid,vout:0});const result=await f.send();assert.equal(result.failed.length,1);assert.equal(f.calls.length,0);assert.deepEqual(await collectIntents(f.store),[]);
  f.blocked.length=0;await f.send();assert.equal(f.calls.length,1);
});

test("new delegation stopped before transport releases only its proven unsubmitted inputs",async t=>{
  const f=await fixture(t);f.afterSave=()=>{f.allow=false;};const result=await f.send();assert.equal(result.failed.length,1);assert.equal(f.calls.length,0);assert.equal((await collectIntents(f.store))[0].state,"delegation_not_submitted");assert.deepEqual(await f.repository.getLockedVtxoOutpoints(),[]);
});

test("restored uncertain delegation cannot be cleared by a paused policy or a conflicting reservation",async t=>{
  const f=await fixture(t);f.transport=async()=>{throw new Error("fixture lost reply");};await f.send();await f.reopen();f.allow=false;await assert.rejects(f.send(),/paused/);assert.equal((await collectIntents(f.store))[0].state,"delegation_pending");
  f.allow=true;f.blocked.push({txid:f.coin.txid,vout:0});await assert.rejects(f.send(),/reserved/);assert.equal(f.calls.length,1);assert.equal((await collectIntents(f.store))[0].state,"delegation_pending");
});

test("paid delegation and foreign destinations require different consent",async t=>{
  const f=await fixture(t);f.fee="1";await assert.rejects(f.send(),/fee consent/);assert.equal(f.calls.length,0);
  f.fee="0";const other=await fixture(t);await assert.rejects((await f.manager)!.delegate([f.coin],await other.wallet.getAddress()),/not owned/);assert.equal(f.calls.length,0);
});

// A phrase discovers funds; it cannot recreate an undisclosed signed attempt.
test("fresh phrase with empty SDK storage discovers delegate funds through public metadata",async t=>{
  const f=await fixture(t);await f.send();
  const fresh=await f.fresh();t.after(()=>fresh.dispose());
  assert.deepEqual(await collectIntents(fresh.intentRepository!),[]);
  await fresh.restore({gapLimit:5});
  assert.equal((await fresh.getSpendableVtxos()).some(coin=>coin.txid===f.coin.txid),true);
  assert.equal(f.calls.length,1,"read-only phrase discovery creates no new authorization");
});

test("failed pre-transport cleanup retains the exact local reservation",async t=>{
  const f=await fixture(t);f.afterSave=()=>{f.allow=false;f.fail=true;};await f.send();
  assert.equal(f.calls.length,0);assert.equal((await collectIntents(f.store))[0].state,"delegation_pending");
  assert.deepEqual(await f.repository.getLockedVtxoOutpoints(),[{txid:f.coin.txid,vout:0}]);
});

test("SDK startup delegation continues eligible inputs after an older attempt cannot be resolved",async()=>{
  const {VtxoManager}=await import("@arkade-os/sdk");
  const eligible={txid:"ab".repeat(32),vout:0,script:"51"};let delegated=0;
  const wallet={
    getDelegateManager:async()=>({resume:async()=>{throw new Error("Original attempt still needs provider evidence");},
      delegate:async(coins:unknown[],address:string)=>{assert.equal(address,"owned");assert.equal(coins.length,1);delegated++;return {delegated:[],failed:[]};}}),
    getVtxos:async()=>[eligible],getAddress:async()=>"owned",
  } as unknown as Wallet;
  const manager=new VtxoManager(wallet,false);
  try{await manager.delegateVtxos();assert.equal(delegated,1);}finally{await manager.dispose();}
});

test("a failed exact delegation retry reserves its inputs without preventing another authorization",async t=>{
  const f=await fixture(t);f.transport=async()=>{throw new Error("Original attempt needs provider evidence");};await f.send();
  const first=f.calls[0].proof;
  const independent={...f.coin,txid:"cd".repeat(32)};
  f.transport=async()=>{if(f.calls.at(-1)!.proof===first)throw new Error("Original attempt needs provider evidence");};
  const result=await (await f.manager)!.delegate([f.coin,independent],await f.wallet.getAddress());
  assert.deepEqual(result.delegated.map(coin=>coin.txid),[independent.txid]);assert.equal(result.failed.length,1);
  assert.deepEqual(await f.repository.getLockedVtxoOutpoints(),[{txid:f.coin.txid,vout:0}]);
  assert.deepEqual((await collectIntents(f.store)).map(record=>record.state).sort(),["delegation_pending","delegation_scheduled"]);
});

test("fresh SDK storage replaces a previously scheduled same-wallet renewal without stranding funds",async t=>{
  const f=await fixture(t);let original: string|undefined;
  f.transport=async()=>{const call=f.calls.at(-1)!;if(original&&original!==call.proof&&call.replace)throw new Error("Pending task has overlapping inputs");original=call.proof;};
  await f.send();const fresh=await f.fresh();t.after(()=>fresh.dispose());await fresh.restore({gapLimit:5});
  const result=await (await fresh.getDelegateManager())!.delegate([f.coin],await fresh.getAddress(),new Date(Date.now()+600000));
  assert.equal(result.failed.length,0);assert.equal(f.calls.length,2);assert.equal(f.calls[1].replace,false);
  assert.deepEqual(await fresh.intentRepository!.getLockedVtxoOutpoints(),[]);
  assert.equal((await collectIntents(fresh.intentRepository!))[0].delegationOptions?.rejectReplace,false);
});

test("a saved authorization without exact transport options stays non-executable and reserved",async t=>{
  const f=await fixture(t);f.transport=async()=>{throw new Error("Lost response");};await f.send();
  const [record]=await collectIntents(f.store);await f.store.saveBatchRegistration({...record,delegationOptions:undefined});await f.reopen();
  await assert.rejects((await f.manager)!.resume!(),/exact transport policy/);assert.equal(f.calls.length,1);
  assert.deepEqual(await f.repository.getLockedVtxoOutpoints(),[{txid:f.coin.txid,vout:0}]);
});

test("delegation never signs a marketplace or swap contract even when its leaf matches the delegate",async t=>{
  const f=await fixture(t);const {collectContracts}=await import("@arkade-os/sdk");
  const [contract]=await collectContracts(f.wallet.contractRepository,{script:f.coin.script});
  await f.wallet.contractRepository.saveContract({...contract,type:"escrow"});
  const result=await f.send();assert.equal(result.delegated.length,0);assert.equal(f.calls.length,0);assert.deepEqual(await collectIntents(f.store),[]);
});

test("SDK startup resumption joins an authorization already being disclosed",async t=>{
  const f=await fixture(t);let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
  f.transport=async()=>{entered();await held;};
  const sending=f.send();await started;const restoring=(await f.manager)!.resume!();
  await new Promise<void>(resolve=>setImmediate(resolve));release();await Promise.all([sending,restoring]);
  assert.equal(f.calls.length,1,"the SDK owner must not disclose the same exact request twice concurrently");
});

test("twenty overlapping scheduled-input hints share coverage reads and perform zero provider preparation",async t=>{
  const f=await fixture(t);await f.send();for(const key of Object.keys(f.metrics) as (keyof typeof f.metrics)[])f.metrics[key]=0;
  await Promise.all(Array.from({length:20},()=>f.send()));
  t.diagnostic(JSON.stringify({fixture:"20 unchanged scheduled delegation hints",...f.metrics,newPosts:f.calls.length-1}));
  assert.equal(f.calls.length,1);assert.deepEqual(f.metrics,{arkInfo:0,delegateInfo:0,intentReads:1,intentRows:1});
});
test("delegation coalesces hints while retaining newly arriving inputs for one follow-up",async t=>{
  const f=await fixture(t);let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
  f.transport=async()=>{if(f.calls.length===1){entered();await held;}};
  const first=f.send();await started;
  const newCoin={...f.coin,txid:"be".repeat(32)},manager=(await f.manager)!,destination=await f.wallet.getAddress();
  const hints=Array.from({length:20},()=>manager.delegate([f.coin,newCoin],destination));
  release();await Promise.all([first,...hints]);
  assert.equal(f.calls.length,2);const records=await collectIntents(f.store);assert.equal(records.length,2);assert.deepEqual(records.flatMap(record=>record.proofInputs.map(p=>p.txid)).sort(),[f.coin.txid,newCoin.txid].sort());
  assert.deepEqual(await f.repository.getLockedVtxoOutpoints(),[]);
});

test("distinct delegation schedule requests preserve their terms and still require current fee consent",async t=>{
  const f=await fixture(t),manager=(await f.manager)!,address=await f.wallet.getAddress(),at=new Date(Date.now()+600000);
  await Promise.all([manager.delegate([f.coin],address,at),manager.delegate([f.coin],address,new Date(at.getTime()+60000))]);
  assert.equal(f.calls.length,2);assert.deepEqual(f.calls.map(call=>JSON.parse(call.message).valid_at),[Math.floor(at.getTime()/1000),Math.floor(at.getTime()/1000)+60]);
  f.fee="1";await assert.rejects(manager.delegate([f.coin],address,new Date(at.getTime()+120000)),/fee consent/);assert.equal(f.calls.length,2);
});
test("paused delegation drops no new inputs and a later eligible session resumes through the same owner",async t=>{
  const f=await fixture(t);let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
  f.transport=async()=>{entered();await held;};
  const initial=f.send();await started;f.allow=false;
  const independent={...f.coin,txid:"ef".repeat(32)},manager=(await f.manager)!,address=await f.wallet.getAddress();
  const hint=manager.delegate([independent],address);release();await Promise.all([initial,hint]);
  assert.equal(f.calls.length,1);f.allow=true;f.transport=async()=>{};await manager.delegate([independent],address);assert.equal(f.calls.length,2);
});
