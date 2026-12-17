import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {Wallet,SingleKey,MnemonicIdentity,InMemoryWalletRepository,InMemoryContractRepository,InMemoryBatchRegistrationRepository,
  RestOperatorProvider,RestIndexerProvider,CSVMultisigTapscript,Transaction,OnchainWallet,serializeExitPackage,ChainTxType,
  ArkAddress,ArkadeContractHandler,type OnchainProvider,type VirtualCoin,type OperatorInfo} from "@arkade-os/sdk";
import {createSwapClient,InMemoryAssetSwapRepository,restoreSwapRecord,type SwapClient,type CorridorSwapRecord} from "@arkade-os/swap";
import {getSwapLockedOutpoints} from "@arkade-os/swap/repositories/indexedDB";
import {
  lightningExitTerms,ReceivingSession,receiveKeys,type ReceivingOptions,lightningExitPolicy,
  prepareCombinedClaim,
} from "./lightning";
import {hex} from "../protocol";
import {newPhrase,deriveKeys} from "./keys";
import {arkOnly,arkBalanceView,walletNetwork} from "./ark";
import {swapClientFixture} from "../../test/swap-client-fixture";
import {executeSavedExit} from "./bitcoin-recovery";
import {localRecovery,recoveryRecord,saveRecovery,queueRecovery,acknowledgeRecovery} from "./recovery-store";
import {recoveryDigest,RecoveryReplicas,recoveryHeads,decodeRecovery} from "./recovery";
import {readExitPackage,verifyExitGraph,prepareSavedOwnedExit,type ExitMaterial} from "./exit";
import {relayFixture} from "../../test/relay-fixture";
import {lightningClientOptions,lightningSolver,fixtureInvoice} from "../../test/lightning-fixture";
import {sha256} from "@noble/hashes/sha2.js";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {receivingSession} from "./receiving";

await import(new URL("../../public/wasm_exec.js",import.meta.url).href);
const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
const go=new runtime.Go();void go.run((await WebAssembly.instantiate(await readFile(new URL("../../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);

async function fixture(){
  const originalFetch=globalThis.fetch,originalSigner=walletNetwork.signer;
  const phrase=newPhrase(),operator=SingleKey.fromRandomBytes(),operatorKey=hex(await operator.xOnlyPublicKey());
  walletNetwork.signer="02"+operatorKey;
  const rawInfo={...arkFixtureInfo(),signerPubkey:walletNetwork.signer,forfeitPubkey:walletNetwork.signer,
    checkpointTapscript:hex(CSVMultisigTapscript.encode({pubkeys:[await operator.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}).script)};
  globalThis.fetch=async()=>Response.json(rawInfo);
  const info=await new RestOperatorProvider("https://fixture.invalid").getInfo();
  const a=await relayFixture(),b=await relayFixture();
  const derived=deriveKeys(phrase),key=derived.recovery,account=crypto.randomUUID();
  const replicas=new RecoveryReplicas([a.url,b.url],key);
  derived.coordination.fill(0);derived.lifecycles.fill(0);
  const coins:VirtualCoin[]=[],roots=new Map<string,Transaction>();
  const calls={submit:0,finalize:0,pending:0,bitcoin:0,maturity:0,graphs:0,observations:0,vtxos:0};
  const fetchCoins=(filter:{scripts?:string[];outpoints?:{txid:string;vout:number}[]})=>coins.filter(c=>filter.scripts?.includes(c.script)||filter.outpoints?.some(p=>p.txid===c.txid&&p.vout===c.vout));
  class Indexer extends RestIndexerProvider {
    override async getVtxos(filter:Parameters<RestIndexerProvider["getVtxos"]>[0]){calls.vtxos++;return {vtxos:fetchCoins(filter??{})};}
    override async subscribeForScripts(){return "fixture";}
    override async unsubscribeForScripts(){}
    override async *getSubscription(_id:string,signal:AbortSignal){if(!signal.aborted)await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));}
    override async getVtxoChain(point:{txid:string;vout:number}){calls.graphs++;return {chain:[{txid:point.txid,type:ChainTxType.COMMITMENT,spends:[],expiresAt:"0"}]};}
    override async getVirtualTxs(){return {txs:[]};}
  }
  const indexer=new Indexer("https://fixture.invalid");
  globalThis.fetch=async(input)=>{
    const url=new URL(String(input));
    if(url.pathname==="/v1/info")return Response.json(rawInfo);
    if(url.pathname==="/v1/indexer/vtxos"){
      calls.observations++;
      return Response.json({vtxos:fetchCoins({outpoints:url.searchParams.getAll("outpoints").map(p=>({txid:p.split(":")[0],vout:Number(p.split(":")[1])}))}).map(c=>({outpoint:{txid:c.txid,vout:c.vout},amount:String(c.value),script:c.script,
        createdAt:"1",expiresAt:String(Math.floor(Date.now()/1000)+86400),isSpent:!!c.isSpent,isSwept:false,isUnrolled:false,isPreconfirmed:true,spentBy:"",settledBy:"",commitmentTxids:[]}))});
    }
    throw new Error("unexpected fixture fetch");
  };
  const provider=new class extends RestOperatorProvider{
    override async getInfo():Promise<OperatorInfo>{return info;}
    override async submitTx():Promise<never>{calls.submit++;throw new Error("Bitcoin recovery must not submit an Ark transaction.");}
    override async finalizeTx():Promise<never>{calls.finalize++;throw new Error("Bitcoin recovery must not finalize an Ark transaction.");}
    override async getPendingTxs():Promise<never>{calls.pending++;throw new Error("Bitcoin recovery must not query Ark pending work.");}
  }("https://fixture.invalid");
  const wallets:Wallet[]=[],clients:SwapClient[]=[];
  let store=new InMemoryAssetSwapRepository();
  async function open(){const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:MnemonicIdentity.fromMnemonic(phrase,{isMainnet:false}),walletMode:"hd",settlementConfig:false,
    operatorProvider:provider,indexerProvider:indexer,onchainProvider:arkOnly,storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryBatchRegistrationRepository()}});
    wallets.push(wallet);return wallet;}
  try{
    let wallet=await open();
    const solver=await lightningSolver(operatorKey,Number(info.unilateralExitDelay));
    const clientFor=(wallet:Wallet)=>{
      const view=new Proxy(wallet,{get(target,name){if(name==="getBalance")return ()=>arkBalanceView(target).getBalance();const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;}});
      const client=createSwapClient({wallet:view,repository:store,...lightningClientOptions(solver)});
      clients.push(client);return client;
    };
    const client=clientFor(wallet);
    const quote=await client.quote({via:"lightning",amount:10000n,amountOn:"give"});await client.accept(quote);
    const record=await store.getSwapRecord(quote.id) as CorridorSwapRecord;
    const checkpoint=async(record:CorridorSwapRecord)=>{
      const saved=await queueRecovery(account,key,`rfq:${record.id}`,{...record},false);
      await replicas.checkpoint(saved.event,saved.parts);await acknowledgeRecovery(account,saved.entity,saved.event.id);
    };
    const script=(await receiveKeys(wallet,record)).script;
    const root=new Transaction({version:2});root.addInput({txid:"01".repeat(32),index:0});root.addOutput({script:script.pkScript,amount:9900n});roots.set(root.id,root);
    const coin:VirtualCoin={txid:root.id,vout:0,value:9900,script:hex(script.pkScript),createdAt:new Date(),isUnrolled:false,isSpent:false,isPreconfirmed:false,status:{confirmed:true}};
    const destination=(await OnchainWallet.create(wallet.identity,"mutinynet",arkOnly)).address;
    return {a,b,key,account,record,root,coin,calls,replicas,destination,
      wallet:()=>wallet,
      async invoice(){await checkpoint(record);return record.artifact!.kind==="invoice"?record.artifact!.bolt11:undefined;},
      async fund(){coins.push(coin);await (await wallet.getContractManager()).getContractsWithVtxos(undefined,undefined,{requireSynced:true,maxSyncAgeMs:0});},
      async collect(){
        const keys=await receiveKeys(wallet,record);
        try{
          const material=await prepareSavedOwnedExit(wallet,coin,new Map(),{[root.id]:root.hex},destination,
            {identity:keys.signer,params:{...record.lockupParams!,preimage:hex(keys.preimage)}});
          await verifyExitGraph(material);
          const saved=await queueRecovery(account,key,`exit:${material.outpoint}`,material);
          await replicas.checkpoint(saved.event,saved.parts);await acknowledgeRecovery(account,saved.entity,saved.event.id);
        }finally{keys.preimage.fill(0);}
      },
      async outgoing(){
        await client.start();
        const address=await wallet.getAddress(),preimage=crypto.getRandomValues(new Uint8Array(32));
        const root=new Transaction({version:2});root.addInput({txid:"02".repeat(32),index:0});root.addOutput({script:ArkAddress.decode(address).pkScript,amount:42000n});
        const c:VirtualCoin={txid:root.id,vout:0,value:42000,script:hex(root.getOutput(0).script!),createdAt:new Date(),isUnrolled:false,isSpent:false,
          isPreconfirmed:false,status:{confirmed:true}};
        coins.push(c);roots.set(root.id,root);
        await wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});
        const quote=await client.quote({to:fixtureInvoice(hex(sha256(preimage)),10000)});preimage.fill(0);
        await assert.rejects(client.accept(quote),/Bitcoin recovery must not submit/);
        const send=await store.getSwapRecord(quote.id) as CorridorSwapRecord;await checkpoint(send);
        const material=await prepareSavedOwnedExit(wallet,c,new Map(),{[root.id]:root.hex},destination);await verifyExitGraph(material);
        const saved=await queueRecovery(account,key,`exit:${material.outpoint}`,material);
        await replicas.checkpoint(saved.event,saved.parts);await acknowledgeRecovery(account,saved.entity,saved.event.id);
        return send;
      },
      async restore(phraseOnly=false){
        const heads=recoveryHeads(key,[...a.records.values()]);
        if(phraseOnly)await new Promise<void>((resolve,reject)=>{
          const request=indexedDB.deleteDatabase(`arket.v3.mutinynet:arket-local-v1.recovery:${account}`);
          request.onsuccess=()=>resolve();request.onerror=()=>reject(request.error);
        });
        for(const [entity,{event,record:decoded}]of heads)await saveRecovery(account,{entity,event,digest:recoveryDigest(decoded.payload),pending:0});
        for(const client of clients)await client[Symbol.asyncDispose]();
        for(const original of wallets)await original.dispose();
        clients.length=0;wallets.length=0;
        await store[Symbol.asyncDispose]();store=new InMemoryAssetSwapRepository();
        wallet=await open(); // New signer and empty SDK repositories, no original signing state.
        for(const [entity,{record}]of heads)if(entity.startsWith("rfq:"))await restoreSwapRecord(store,record.payload as unknown as CorridorSwapRecord);
        // Independent Bitcoin exit needs the phrase + authenticated swap and graph;
        // it neither starts a replacement claim nor waits on SDK/operator readiness.
      },
      async close(){for(const client of clients)await client[Symbol.asyncDispose]();await store[Symbol.asyncDispose]();for(const wallet of wallets)await wallet.dispose();replicas.close();await a.close();await b.close();globalThis.fetch=originalFetch;walletNetwork.signer=originalSigner;key.fill(0);},
    };
  }catch(error){for(const client of clients)await client[Symbol.asyncDispose]();for(const wallet of wallets)await wallet.dispose();replicas.close();await a.close();await b.close();globalThis.fetch=originalFetch;walletNetwork.signer=originalSigner;throw error;}
}

async function bitcoinSwap(f:Awaited<ReturnType<typeof fixture>>,material:ExitMaterial){
 const pkg=readExitPackage(material),raws=new Map(Object.entries(material.roots).map(([id,raw])=>[id,Transaction.fromRaw(Uint8Array.from(Buffer.from(raw,"hex")))]));
 for(const step of pkg.steps)if(step.kind==="bump")raws.set(step.parentTxid,Transaction.fromRaw(Uint8Array.from(Buffer.from(step.parentHex,"hex"))));
 const broadcasts:string[]=[],spent=new Map<string,string>(),origins=new Map<string,number>();let tip=Math.floor(Date.now()/1000),unavailable=false,lose=false;
 const records=await f.replicas.read((await localRecovery(f.account)).flatMap(saved=>[saved.event,...saved.parts??[]]));
 const provider:OnchainProvider={...arkOnly,
  async getFeeRate(){return 1;},async getChainTip(){if(unavailable)throw new Error("Bitcoin provider unavailable");return {height:10000,time:tip,hash:"11".repeat(32)};},
  async getTxStatus(id){if(unavailable)throw new Error("Bitcoin provider unavailable");if(!raws.has(id))throw Object.assign(new Error("missing"),{status:404});return {confirmed:true,blockHeight:100,blockTime:origins.get(id)??1};},
  async getTxOutspends(id){if(unavailable)throw new Error("Bitcoin provider unavailable");return Array.from({length:raws.get(id)!.outputsLength},(_,i)=>({spent:spent.has(`${id}:${i}`),txid:spent.get(`${id}:${i}`)}));},
  async broadcastTransaction(...values){assert.equal(values.length,1);broadcasts.push(values[0]);const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(values[0],"hex")));
   raws.set(tx.id,tx);for(let i=0;i<tx.inputsLength;i++){const input=tx.getInput(i);spent.set(`${hex(input.txid!)}:${input.index}`,tx.id);}
   if(lose){lose=false;throw new Error("Bitcoin accepted response lost");}return tx.id;},
 };
 const identity=f.wallet().identity as MnemonicIdentity,feeWallet=await OnchainWallet.create(identity,"mutinynet",provider);
 const run=(authority=async()=>{},progress:Parameters<typeof executeSavedExit>[0]["progress"]=()=>{},abort=new AbortController())=>
  executeSavedExit({account:f.account,key:f.key,replicas:f.replicas,material,feeWallet,provider,abort,feeRate:1,maxFee:0,authority,progress,records,lightning:{identity}});
 return {run,records,broadcasts,spent,identity,origins,provider,feeWallet,lose:()=>{lose=true;},outage:()=>{unavailable=true;},maturity:(time:number)=>{tip=time;}};
}

async function fragments(f:Awaited<ReturnType<typeof fixture>>,values=[4000,5900],sharedRoot=true,ancestor=false){
 await f.invoice();const keys=await receiveKeys(f.wallet(),f.record),materials:ExitMaterial[]=[];
 try{
  let root=new Transaction({version:2});root.addInput({txid:"08".repeat(32),index:0});
  for(const value of values)root.addOutput({script:keys.script.pkScript,amount:BigInt(value)});
  const transactions=new Map<string,Transaction>(),roots:Record<string,string>={};
  if(ancestor){
   const owner=f.wallet().identity,bitcoin=await OnchainWallet.create(owner,"mutinynet",arkOnly),source=new Transaction({version:2});
   source.addInput({txid:"09".repeat(32),index:0});source.addOutput({script:bitcoin.onchainP2TR.script!,amount:BigInt(values.reduce((a,b)=>a+b,0))});
   const parent=new Transaction({version:2}),prevout=source.getOutput(0);
   parent.addInput({txid:source.id,index:0,tapInternalKey:await owner.xOnlyPublicKey(),witnessUtxo:{script:prevout.script!,amount:prevout.amount!}});
   for(const value of values)parent.addOutput({script:keys.script.pkScript,amount:BigInt(value)});
   root=await owner.sign(parent);root.finalize();transactions.set(root.id,root);roots[source.id]=source.hex;
  }
  for(const [i,value]of values.entries()){
   const parent=sharedRoot?root:new Transaction({version:2});
   if(!sharedRoot){parent.addInput({txid:"08".repeat(32),index:i});parent.addOutput({script:keys.script.pkScript,amount:BigInt(value)});}
   const material=await prepareSavedOwnedExit(f.wallet(),{txid:parent.id,vout:sharedRoot?i:0,value,script:hex(keys.script.pkScript)},transactions,ancestor?roots:{[parent.id]:parent.hex},f.destination,
    {identity:keys.signer,params:{...f.record.lockupParams!,preimage:hex(keys.preimage)}});
   await verifyExitGraph(material);materials.push(material);
   const saved=await queueRecovery(f.account,f.key,`exit:${material.outpoint}`,material);
   await f.replicas.checkpoint(saved.event,saved.parts);await acknowledgeRecovery(f.account,saved.entity,saved.event.id);
  }
 }finally{keys.preimage.fill(0);}
 const records=recoveryHeads(f.key,(await localRecovery(f.account)).flatMap(value=>[value.event,...value.parts??[]]));
 const identity=f.wallet().identity as MnemonicIdentity,feeWallet=await OnchainWallet.create(identity,"mutinynet",arkOnly);
 return {materials,records,identity,feeWallet,prepare:(inputs=materials)=>prepareCombinedClaim(inputs,records,identity,feeWallet,1)};
}

test("fragmented Lightning prepares one SDK-signed atomic Bitcoin claim; original signatures remain unchanged",async t=>{
 const f=await fixture();try{
  const fragmentsFixture=await fragments(f,undefined,true,true),before=await localRecovery(f.account),calls={...f.calls},started=performance.now();
  const material=await fragmentsFixture.prepare(),preparationMs=performance.now()-started;
  assert.equal(material.inputs?.length,2);assert.equal(Object.keys(material.roots).length,1);
  const pkg=await verifyExitGraph(material),sweep=pkg.steps.find(step=>step.kind==="sweep")!;
  assert.equal(pkg.steps.filter(step=>step.kind==="bump").length,1,"shared signed ancestor is stored once");
  const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(sweep.hex,"hex")));assert.equal(tx.inputsLength,2);assert.equal(tx.outputsLength,1);
  const saved=await queueRecovery(f.account,f.key,`exit-combined:${f.record.id}`,material);
  await f.replicas.checkpoint(saved.event,saved.parts);await acknowledgeRecovery(f.account,saved.entity,saved.event.id);
  const chain=await bitcoinSwap(f,material);await chain.run();assert.equal(chain.broadcasts.length,1);
  for(const input of material.inputs!)assert.equal(chain.spent.get(input.outpoint),tx.id);
  for(const original of before)assert.equal(JSON.stringify((await recoveryRecord(f.account,original.entity))!.event)===JSON.stringify(original.event),true);
  assert.deepEqual(f.calls,calls);
  t.diagnostic(JSON.stringify({fixture:"atomic fragmented Bitcoin claim",inputs:2,preparationMs:+preparationMs.toFixed(2),
    savedBytes:JSON.stringify(saved.event).length,bitcoinBroadcasts:1,arkRequests:0,liveNetwork:false}));
 }finally{await f.close();}
});

test("combined claim rejects duplicate, missing, changed and insufficient fragments and an altered second signature",async()=>{
 const f=await fixture();try{
  const parts=await fragments(f);
  await assert.rejects(parts.prepare([parts.materials[0],parts.materials[0]]),/distinct/);
  await assert.rejects(parts.prepare([parts.materials[0]]),/2–100/);
  const changed=structuredClone(parts.materials);changed[1].value++;
  await assert.rejects(parts.prepare(changed),/match/);
  const material=await parts.prepare(),pkg=readExitPackage(material),sweep=pkg.steps.find(step=>step.kind==="sweep")!;
  const changedFee=structuredClone(material),feePackage=readExitPackage(changedFee),feeStep=feePackage.steps.find(step=>step.kind==="sweep")!;
  const changedTx=Transaction.fromRaw(Uint8Array.from(Buffer.from(feeStep.hex,"hex")));
  changedTx.updateOutput(0,{amount:changedTx.getOutput(0).amount!-1n},true);feeStep.txid=changedTx.id;feeStep.hex=changedTx.hex;
  changedFee.package=serializeExitPackage(feePackage);await assert.rejects(verifyExitGraph(changedFee),/verification/);
  const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(sweep.hex,"hex")));
  const witness=tx.getInput(1).finalScriptWitness!;witness[0][0]^=1;tx.updateInput(1,{finalScriptWitness:witness},true);
  sweep.hex=tx.hex;material.package=serializeExitPackage(pkg);await assert.rejects(verifyExitGraph(material),/verification/);
  const short=await fragments(f,[1000,2000]);await assert.rejects(short.prepare(),/below the expected/);
 }finally{await f.close();}
});

test("combined claim waits for every fragment, rejects a spent fragment, and checks first disclosure after awaited reads",async t=>{
 const f=await fixture();try{
  const parts=await fragments(f,undefined,false),material=await parts.prepare();
  await queueRecovery(f.account,f.key,`exit-combined:${f.record.id}`,material);
  const chain=await bitcoinSwap(f,material);
  const late=material.inputs![1].outpoint.split(":")[0];chain.origins.set(late,Math.floor(Date.now()/1000));
  const abort=new AbortController();
  await assert.rejects(chain.run(async()=>{},event=>{if(event.status==="waiting_csv")abort.abort();},abort));assert.equal(chain.broadcasts.length,0);
  chain.origins.set(late,1);chain.spent.set(material.inputs![1].outpoint,"ff".repeat(32));
  await assert.rejects(chain.run(),/already spent/);assert.equal(chain.broadcasts.length,0);chain.spent.clear();
  let checks=0;await assert.rejects(chain.run(async()=>{if(++checks===3)t.mock.method(Date,"now",()=>Number(f.record.refundLocktime)*1000+1);}),/deadline/);
  assert.equal(chain.broadcasts.length,0);
 }finally{await f.close();}
});

test("combined claim backup interruption and phrase restore retain exact bytes; lost accepted replies reconcile after the deadline",async t=>{
 const f=await fixture();try{
  const parts=await fragments(f),material=await parts.prepare(),saved=await queueRecovery(f.account,f.key,`exit-combined:${f.record.id}`,material);
  const interrupted=await bitcoinSwap(f,material);
  f.b.rejectWrites=true;await assert.rejects(interrupted.run());assert.equal(interrupted.broadcasts.length,0);
  assert.equal(f.b.records.has(saved.event.id),false);
  f.b.rejectWrites=false;await f.restore(true);
  const restored=(await recoveryRecord(f.account,saved.entity))!;assert.equal(JSON.stringify(restored.event)===JSON.stringify(saved.event),true);
  const recovered=decodeRecovery(f.key,restored.event,restored.parts).payload as ExitMaterial,chain=await bitcoinSwap(f,recovered);
  chain.lose();await assert.rejects(chain.run(),/response lost/);assert.equal(chain.broadcasts.length,1);
  assert.deepEqual(f.b.records.get(saved.event.id),saved.event);
  assert.equal(chain.broadcasts[0],readExitPackage(material).steps.find(step=>step.kind==="sweep")!.hex);
  t.mock.method(Date,"now",()=>Number(f.record.refundLocktime)*1000+1);
  await chain.run();assert.equal(chain.broadcasts.length,1);assert.equal(f.calls.submit,0);
 }finally{await f.close();}
});

test("restored Lightning exits bind invoice amount and hash and require a finite claim window",async()=>{
 const f=await fixture();try{
  const {record}=f;
  const incoming=(hash:string,amount:number)=>({...record,artifact:{kind:"invoice" as const,bolt11:fixtureInvoice(hash,amount)}});
  assert.equal(lightningExitTerms(incoming(record.lock.hash,10000)).fundAmount,10000);
  assert.throws(()=>lightningExitTerms(incoming(record.lock.hash,9900)),/invoice amount/);
  assert.throws(()=>lightningExitTerms(incoming("01".repeat(32),10000)),/invoice hash/);
  for(const expiresAt of [NaN,Infinity,record.refundLocktime])
    assert.throws(()=>lightningExitTerms({...record,expiresAt}),/claim window/);
 }finally{await f.close();}
});

test("saved conditional Lightning claim executes with no Ark/coordinator and exact accepted-reply recovery past the deadline",async t=>{
 const f=await fixture();try{
  await f.invoice();await f.fund();await f.collect();await f.restore(true);
  const saved=(await recoveryRecord(f.account,`exit:${f.root.id}:0`))!,material=decodeRecovery(f.key,saved.event).payload as ExitMaterial;
  const chain=await bitcoinSwap(f,material),before={...f.calls};
  assert.equal((await lightningExitPolicy(material,chain.records,chain.identity))?.kind,"claim");
  chain.lose();await assert.rejects(chain.run(),/response lost/);
  t.mock.method(Date,"now",()=>Number(f.record.refundLocktime)*1000+1);
  await chain.run();assert.equal(chain.broadcasts.length,1);
  assert.equal(chain.broadcasts[0],readExitPackage(material).steps.find(step=>step.kind==="sweep")!.hex);
  assert.deepEqual(f.calls,before,"Bitcoin execution must not open Ark or coordinator transport");
  assert.equal((await recoveryRecord(f.account,`exit:${f.root.id}:0`))!.event.id,saved.event.id);
 }finally{await f.close();}
});

test("backup without submission then phrase restore cannot first disclose a Bitcoin claim after the deadline",async t=>{
 const f=await fixture();try{
  await f.invoice();await f.fund();await f.collect();await f.restore(true);
  const material=decodeRecovery(f.key,(await recoveryRecord(f.account,`exit:${f.root.id}:0`))!.event).payload as ExitMaterial;
  const chain=await bitcoinSwap(f,material);
  chain.maturity(Number(f.record.refundLocktime)+1);
  await assert.rejects(chain.run(),/deadline/);assert.equal(chain.broadcasts.length,0);
  chain.maturity(Math.floor(Date.now()/1000));
  t.mock.method(Date,"now",()=>Number(f.record.refundLocktime)*1000+1);
  await assert.rejects(chain.run(),/deadline/);assert.equal(chain.broadcasts.length,0);assert.equal(f.calls.submit,0);
 }finally{await f.close();}
});

test("Bitcoin claim rechecks first disclosure after awaited authority and spend reads",async t=>{
 const f=await fixture();try{
  await f.invoice();await f.fund();await f.collect();
  const material=decodeRecovery(f.key,(await recoveryRecord(f.account,`exit:${f.root.id}:0`))!.event).payload as ExitMaterial;
  const chain=await bitcoinSwap(f,material);let checks=0;
  await assert.rejects(chain.run(async()=>{if(++checks===3)t.mock.method(Date,"now",()=>Number(f.record.refundLocktime)*1000+1);}),/deadline/);
  assert.equal(chain.broadcasts.length,0);
 }finally{await f.close();}
});

test("a receive fragment cannot disclose the invoice secret through a single-output Bitcoin exit",async()=>{
 const f=await fixture();try{
  await f.invoice();const keys=await receiveKeys(f.wallet(),f.record);
  let material:ExitMaterial;
  try{
   const root=new Transaction({version:2});root.addInput({txid:"08".repeat(32),index:0});root.addOutput({script:keys.script.pkScript,amount:4000n});
   material=await prepareSavedOwnedExit(f.wallet(),{txid:root.id,vout:0,value:4000,script:hex(keys.script.pkScript)},new Map(),{[root.id]:root.hex},f.destination,
    {identity:keys.signer,params:{...f.record.lockupParams!,preimage:hex(keys.preimage)}});
  }finally{keys.preimage.fill(0);}
  await verifyExitGraph(material);
  const saved=await queueRecovery(f.account,f.key,`exit:${material.outpoint}`,material),chain=await bitcoinSwap(f,material);
  await assert.rejects(chain.run(),/full expected lockup/);assert.equal(chain.broadcasts.length,0);assert.equal(f.calls.submit,0);
  assert.equal((await recoveryRecord(f.account,saved.entity))!.event.id,saved.event.id);
 }finally{await f.close();}
});

test("Lightning Bitcoin recovery rejects altered terms, foreign locators, spent inputs, stale authority and provider outages",async()=>{
 const f=await fixture();try{
  await f.invoice();await f.fund();await f.collect();
  const material=decodeRecovery(f.key,(await recoveryRecord(f.account,`exit:${f.root.id}:0`))!.event).payload as ExitMaterial;
  const missingTerms=await bitcoinSwap(f,material);
  missingTerms.records.delete(`rfq:${f.record.id}`);
  await assert.rejects(missingTerms.run(),/Lightning|conditional/);
  assert.equal(missingTerms.broadcasts.length,0);
  for(const change of ["claimDelay","preimageHash","minClaimSat","signingDescriptor"]){
   const chain=await bitcoinSwap(f,material),record=chain.records.get(`rfq:${f.record.id}`)!.record;
   const altered=structuredClone(record);
   if(change==="signingDescriptor")(altered.payload.profile as {signer:{signingDescriptor:string}}).signer.signingDescriptor=MnemonicIdentity.fromMnemonic(newPhrase(),{isMainnet:false}).descriptor;
   else {
    const params=ArkadeContractHandler.deserializeParams(altered.payload.lockupParams as Record<string,string>);
    params.args[change]=change==="preimageHash"?new Uint8Array(20).fill(17):change==="claimDelay"?BigInt(Number(params.args.claimDelay)+1):1n;
    altered.payload.lockupParams=ArkadeContractHandler.serializeParams(params);
   }
   chain.records.set(record.entity,{...chain.records.get(record.entity)!,record:altered});
   await assert.rejects(chain.run(),/Lightning|conditional|rfq/,change);assert.equal(chain.broadcasts.length,0);
  }
  const chain=await bitcoinSwap(f,material);
  await assert.rejects(chain.run(async()=>{throw new Error("stale writer");}),/stale writer/);
  chain.spent.set(material.outpoint,"ff".repeat(32));await assert.rejects(chain.run(),/already spent/);assert.equal(chain.broadcasts.length,0);
  const outage=await bitcoinSwap(f,material);outage.outage();await assert.rejects(outage.run(),/provider unavailable/);assert.equal(outage.broadcasts.length,0);
 }finally{await f.close();}
});

test("Lightning backup builds a solo refund from the SDK's signed funding checkpoints without an indexer",async t=>{
 const f=await swapClientFixture(t,undefined,true),keys=deriveKeys(newPhrase());
 const wallet=f.wallet,address=await wallet.getAddress(),pkScript=ArkAddress.decode(address).pkScript;
 const root=new Transaction({version:2});root.addInput({txid:"07".repeat(32),index:0});root.addOutput({script:pkScript,amount:50000n});
 const coin={...f.coins[0],txid:root.id,vout:0,script:hex(pkScript),contractScript:hex(pkScript),value:50000};
 f.setCoins([coin]);await wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});
 const destination=(await OnchainWallet.create(wallet.identity,"mutinynet",arkOnly)).address;
 const input=await prepareSavedOwnedExit(wallet,coin,new Map(),{[root.id]:root.hex},destination);
 await verifyExitGraph(input);
 const saved=await queueRecovery(keys.accountID,keys.recovery,`exit:${input.outpoint}`,input);
 await acknowledgeRecovery(keys.accountID,saved.entity,saved.event.id);
 await f.start();
 const quote=await f.client.quote({to:fixtureInvoice("ef".repeat(32),1000)});await f.client.accept(quote);
 const record=await f.record(quote.id);assert.ok(record.fundingTxid);
 const ancestry=t.mock.method(f.indexer,"getVtxoChain",async()=>assert.fail("Saved inputs already cover the funding graph."));
 const connection={wallet,swaps:f.store} as unknown as ReturnType<ReceivingOptions["connection"]>;
 const session=new ReceivingSession({keys,connection:()=>connection,connect:async()=>{},view:()=>({status:"unlocked",connected:true}),
   publish:()=>{},busy:()=>false,refresh:()=>undefined,wakeOutbox:()=>{}});
 t.after(()=>session.close());
 await session.backup(record.id);await session.flushBackups();
 const entity=`exit:${record.fundingTxid}:0`,refund=await recoveryRecord(keys.accountID,entity);
 assert.ok(refund);
 const material=decodeRecovery(keys.recovery,refund.event,refund.parts).payload as ExitMaterial;
 assert.equal(material.script,record.lockupPkScript);
 const pkg=await verifyExitGraph(material);assert.equal(pkg.vtxos[0].path,"unified-htlc-v1:unilateral");
 assert.equal(pkg.steps.filter(s=>s.kind==="bump").length,2);
 await session.backup(record.id);assert.equal((await recoveryRecord(keys.accountID,entity))?.event.id,refund.event.id);
 assert.equal(ancestry.mock.callCount(),0);
});

test("saved outgoing Lightning refund uses its original unilateral CSV after phrase restore without an Ark refund",async()=>{
 const f=await fixture();try{
  const send=await f.outgoing(),{script,descriptor,fundAmount}=lightningExitTerms(send),sender=await f.wallet().signerForDescriptor(descriptor);
  const root=new Transaction({version:2});root.addInput({txid:"06".repeat(32),index:0});root.addOutput({script:script.pkScript,amount:BigInt(fundAmount)});
  const material=await prepareSavedOwnedExit(f.wallet(),{txid:root.id,vout:0,value:fundAmount,script:hex(script.pkScript)},new Map(),{[root.id]:root.hex},f.destination,{identity:sender,params:send.lockupParams!});
  await verifyExitGraph(material);const saved=await queueRecovery(f.account,f.key,`exit:${material.outpoint}`,material);
  await f.replicas.checkpoint(saved.event,saved.parts);await acknowledgeRecovery(f.account,saved.entity,saved.event.id);
  await f.restore(true);const chain=await bitcoinSwap(f,material),before={...f.calls};
  assert.equal((await lightningExitPolicy(material,chain.records,chain.identity))?.kind,"refund");
  chain.maturity(1);const abort=new AbortController();
  await assert.rejects(chain.run(async()=>{},event=>{if(event.status==="waiting_csv")abort.abort();},abort));assert.equal(chain.broadcasts.length,0);
  chain.maturity(1_000_000);await chain.run();assert.equal(chain.broadcasts.length,1);assert.deepEqual(f.calls,before);
  const sweep=readExitPackage(material).steps.find(step=>step.kind==="sweep")!;
  assert.equal(sweep.delay.value,16384);assert.equal(chain.broadcasts[0],sweep.hex);
 }finally{await f.close();}
});

test("an empty wallet defers Lightning until the first command and concurrent opens share its drive",async t=>{
 const f=await swapClientFixture(t);
 await f.client[Symbol.asyncDispose]();
 await f.store.removeSwapRecord(f.swap.id);
 const connection={wallet:f.wallet,swaps:f.store,refundMaturity:f.wallet.onchainProvider} as unknown as ReturnType<ReceivingOptions["connection"]>;
 let state:ReturnType<ReceivingOptions["view"]>={status:"unlocked",connected:true,lightningEnabled:true};
 const owner=receivingSession({keys:deriveKeys(newPhrase()),connection:()=>connection,connect:async()=>{},view:()=>state,
   publish:value=>{state=value;},busy:()=>false,refresh:()=>undefined,wakeOutbox:()=>{}});
 t.after(()=>owner.close());
 const pages=t.mock.method(f.store,"getSwapRecordsPage");
 owner.receivingHint();owner.receivingHint();await owner.pending;
 await owner.restore(new Map());
 owner.receivingHint();await owner.pending;
 assert.deepEqual(pages.mock.calls.map(call=>call.arguments[0]),[{limit:1}]);
 const [first,second]=await Promise.all([owner.open(),owner.open()]);
 assert.equal(first,second);
 await first.send({method:"quoteLightning",invoice:"invalid"});
 assert.equal(state.lightningSend?.phase,"paused");
 assert.equal(f.sdk.calls.submit.length,0);
 const reads=pages.mock.callCount();
 assert.ok(reads>1,"the first command started the SDK");
 owner.receivingHint();await owner.pending;
 assert.equal(pages.mock.callCount(),reads);
});

test("a discarded wallet cannot start a drive after a slow Lightning history check",async t=>{
 const store=new InMemoryAssetSwapRepository();
 const connection={swaps:store} as unknown as ReturnType<ReceivingOptions["connection"]>;
 const owner=receivingSession({keys:deriveKeys(newPhrase()),connection:()=>connection,connect:async()=>{},
   view:()=>({status:"unlocked",connected:true}),publish:()=>assert.fail(),busy:()=>false,refresh:()=>undefined,wakeOutbox:()=>{}});
 const started=t.mock.method(ReceivingSession.prototype,"receivingHint");
 t.mock.method(store,"getSwapRecordsPage",async()=>({items:[{}]}));
 owner.receivingHint();
 const opening=owner.open();
 owner.close();
 await owner.pending;
 await assert.rejects(opening,/session changed/);
 assert.equal(started.mock.callCount(),0);
});

for(const source of ["local","backup","backup during unlock"])test(`Lightning quote funding authority survives recovery from ${source}`,async t=>{
 const f=await swapClientFixture(t);
 await f.fundWallet(50000);
 await f.start();
 const quote=await f.client.quote({to:fixtureInvoice("ef".repeat(32),1000)});
 t.mock.method(f.store,"claimSwapFunding",async()=>{throw new Error("fixture storage");},{times:1});
 await assert.rejects(f.client.accept(quote),/fixture storage/);
 assert.equal(f.sdk.calls.submit.length,0);
 const record=await f.record(quote.id);
 assert.ok(!record.attempts?.length);assert.equal(record.fundingSend,"unsent");
 await f.client[Symbol.asyncDispose]();
 const connection={wallet:f.wallet,swaps:f.store,refundMaturity:f.wallet.onchainProvider} as unknown as ReturnType<ReceivingOptions["connection"]>;
 let state:ReturnType<ReceivingOptions["view"]>={status:"unlocked",connected:true,lightningEnabled:true};
 const keys=deriveKeys(newPhrase());
 const owner=receivingSession({keys,connection:()=>connection,connect:async()=>{},view:()=>state,
   publish:value=>{state=value;},busy:()=>false,refresh:()=>undefined,wakeOutbox:()=>{}});
 t.after(()=>owner.close());
 const starts=t.mock.method(ReceivingSession.prototype,"receivingHint");
 if(source!=="backup during unlock")await f.store.removeSwapRecord(f.swap.id);
 if(source==="local"){
   owner.receivingHint();await owner.pending;
 }else{
   await f.store.removeSwapRecord(quote.id);
   const saved=await queueRecovery(keys.accountID,keys.recovery,"rfq:"+record.id,{...record});
   owner.receivingHint();
   if(source==="backup")await owner.pending;
   await owner.restore(recoveryHeads(keys.recovery,[saved.event,...saved.parts??[]]));
 }
 assert.equal(starts.mock.callCount(),1,"only one drive starts after recovery");
 assert.equal(state.lightningSend?.id,quote.id,"the subscription resumed without a foreground command");
 const session=await owner.open();
 const {lightningSend:approved}=await session.details(quote.id);
 assert.ok(approved);assert.equal(approved.fundAmount,1100);
 const pay=()=>session.send({method:"payLightning",id:quote.id});
 if(source!=="local"){
   assert.equal(approved.recoveryIssue,"attempt_missing");
   await assert.rejects(getSwapLockedOutpoints(f.store),/no exact attempt/);
   await pay();
   assert.equal(f.sdk.calls.submit.length,0);
   return;
 }
 const pages=t.mock.method(f.store,"getSwapRecordsPage");
 state.lightningSend={...approved,fundAmount:1099};
 await assert.rejects(pay(),/payment terms changed/);
 assert.equal(f.sdk.calls.submit.length,0);
 state.lightningSend=approved;
 await pay();
 assert.equal(f.sdk.calls.submit.length,1);
 assert.ok((await f.record(quote.id)).fundingTxid);
 assert.equal(pages.mock.callCount(),0);
});
