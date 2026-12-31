import {executorFixtureInfo,executorFixtureScript} from "./executor-fixture";
import {fixtureSwap} from "./swap-record";
import {
  collectBatchRegistrations,Wallet,OnchainWallet,RestOperatorProvider,RestIndexerProvider,EsploraProvider,
  InMemoryWalletRepository,InMemoryContractRepository,InMemoryBatchRegistrationRepository,ArkAddress,
  HDDescriptorProvider,deriveDescriptorLeafPubKey,VtxoManager,watchExecutorContracts,ExecutorContractHandler,timelockToSequence,
} from "@arkade-os/sdk";
import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {boardingFixture} from "./boarding-fixture";
import {deriveKeys,newPhrase} from "../src/wallet/keys";
import {sdkMaintenance,durableSdkIntents} from "../src/wallet/sdk-maintenance";
import {InputExclusions,assertSdkOutpointsUnlocked} from "../src/wallet/input-exclusions";
import {arkSnapshot,restoreExecutorFunds,PinnedArkProvider} from "../src/wallet/ark";
import {arkHistory,walletActivityReader} from "../src/wallet/activity";
import {InMemoryAssetSwapRepository,getSwapLockedOutpoints,type CorridorSwapRecord} from "@arkade-os/swap";
const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};

for(const kind of ["renewal","boarding","withdrawal","interrupted renewal"] as const)
for(const display of ["held","failed"] as const)
test(`SDK ${kind} completion releases deferred work independently of ${display} balance display`,{timeout:45000},async()=>{
 const f=await boardingFixture(),keys=deriveKeys(newPhrase()),endpoint=f.bitcoinURL.replace(/\/api$/,"");
 const raw=new RestOperatorProvider(endpoint),stored=new InMemoryBatchRegistrationRepository(),swaps=new InMemoryAssetSwapRepository();
 const locked={txid:"dd".repeat(32),vout:0};
 await swaps.saveSwapRecord(fixtureSwap("lightning_send","retained-attempt","pending",{
  attempts:[{kind:"fund",inputs:[locked],transaction:{id:"cc".repeat(32),phase:"submit_attempted"}}] as CorridorSwapRecord["attempts"],
 }));
 const intents=new InputExclusions(()=>undefined,swaps).share(durableSdkIntents(stored));
 let current=true,notifications=0;
 const provider=new PinnedArkProvider({url:endpoint,signer:f.info.signerPubkey},()=>undefined,"fixture");
 const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:keys.bitcoin,walletMode:"hd",settlementConfig:false,operatorProvider:provider,
  indexerProvider:new RestIndexerProvider(endpoint),onchainProvider:new EsploraProvider(f.bitcoinURL),
  storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:intents}});
 const entered=deferred(),gate=deferred();
 const states:unknown[]=[];let displayWork:Promise<unknown>|undefined,operation:Promise<unknown>|undefined;
 provider.wallet=wallet;
 const owner=provider.maintenance=sdkMaintenance(wallet,raw,intents,{current:()=>current,allowed:()=>current,receiving:()=>kind==="boarding",
  chainTip:()=>wallet.onchainProvider.getChainTip(),changed:value=>states.push(value),boardingChanged:value=>states.push(value),
  refresh:()=>displayWork=(async()=>{entered.resolve();await gate.promise;if(display==="failed")throw new Error("fixture balance unavailable");return arkSnapshot(wallet);})(),exclusive:action=>action(),
  settled:()=>{assert.equal(owner.active(),false);notifications++;}});
 try{
  const address=await wallet.getAddress();
  if(kind==="boarding"){
   await f.deposit(await wallet.getBoardingAddress(),42000);owner.start();
  }else{
   const id=await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
   if(kind!=="withdrawal")f.coins.find(coin=>coin.outpoint.txid===id)!.expiresAt=String(Math.floor(Date.now()/1000)+120);
   await (await wallet.getContractManager()).refreshVtxos({includeInactive:true,after:0});
   if(kind==="interrupted renewal")f.loseRegisterReply(true);
   if(kind==="withdrawal"){
    const {prepareWithdrawal}=await import("../src/wallet/withdrawal");
    const destination=(await OnchainWallet.create(keys.bitcoin,"mutinynet",wallet.onchainProvider)).address;
    operation=owner.withdraw(await prepareWithdrawal(wallet,destination,"20000"));
   }else operation=owner.renew();
   operation=operation.then(id=>({id}),error=>({error}));
  }
  let refreshTimer:ReturnType<typeof setTimeout>|undefined;
  const missingRefresh=new Promise<never>((_,reject)=>{
   refreshTimer=setTimeout(()=>reject(new Error(`The balance refresh never started. Maintenance states: ${JSON.stringify(states)}`)),35000);
  });
  try{await Promise.race([entered.promise,missingRefresh]);}
  finally{clearTimeout(refreshTimer);}
  const uncertain=kind==="interrupted renewal";
  const succeeded=(await collectBatchRegistrations(stored)).filter(intent=>intent.state==="batch_succeeded");
  assert.equal(succeeded.length,uncertain?0:1);assert.equal(f.calls.finalize,uncertain?0:1);
  assert.equal(owner.active(),false,"a display read cannot retain SDK contention");
  assert.equal(notifications,1,"the existing completion signal wakes deferred trades");
  if(operation){const result=await operation as {id?:string;error?:unknown};
   if(uncertain){assert.ok(result.error instanceof Error);assert.ok((await intents.getLockedVtxoOutpoints()).length>1);}
   else{assert.ifError(result.error);assert.ok(result.id);if(kind==="withdrawal")assert.equal(result.id,succeeded[0].proofTxId);}}
  assert.equal(states.some(value=>(value as {reason?:string}).reason==="outcome"),uncertain);
  if(display==="held"){
   const reader=walletActivityReader(keys.accountID,arkHistory(wallet),()=>({operations:[]}));
   try{
    const {items}=await reader.read({account:keys.accountID,ids:[]});
    if(uncertain)assert.ok(items.every(row=>row.kind!=="Ark renewal"));
    else{
     const rows=items.filter(row=>row.txid===succeeded[0].commitmentTransactionId);
     assert.equal(rows.length,1,"one Activity row per completed settlement");
     assert.equal(rows[0].kind,kind==="boarding"?"Bitcoin boarding":kind==="renewal"?"Ark renewal":"Bitcoin withdrawal");
     assert.equal(rows[0].id,succeeded[0].proofTxId);
     assert.equal(rows[0].amount,kind==="withdrawal"?20000:42000);
     assert.equal(rows[0].status,kind==="withdrawal"?"submitted":"observed");
    }
   }finally{reader.close();}
  }
  assert.deepEqual(await getSwapLockedOutpoints(swaps),[locked],"display failure cannot resolve another exact attempt");
  const before=states.length;if(display==="held")current=false;gate.resolve();await displayWork?.catch(()=>{});
  assert.equal(states.length,before,"late display work cannot publish into a replacement account");
  assert.equal(notifications,1);assert.deepEqual(await getSwapLockedOutpoints(swaps),[locked]);
 }finally{
  current=false;gate.resolve();await operation;await displayWork?.catch(()=>{});await owner.close();await wallet.dispose();await f.close();
  keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);
 }
});

for(const interruption of ["none","trade preparation","executor trade preparation","trade fee changed","trade fee unavailable","RFQ reserved","RFQ missing bindings","RFQ disjoint","late swap","late intent","storage","storage after registration","forfeit storage","tip unavailable","market reserved","lost reply","closed session","session changed during persistence","session changed during forfeits","session changed in queue","stream disconnected","reserved"] as const)
test(`ordinary SDK renewal owns settlement and retains durable exclusions: ${interruption}`,{timeout:45000},async t=>{
 const f=await boardingFixture(),keys=deriveKeys(newPhrase()),endpoint=f.bitcoinURL.replace(/\/api$/,"");
 const raw=new RestOperatorProvider(endpoint),indexer=new RestIndexerProvider(endpoint),stored=new InMemoryBatchRegistrationRepository();
 let current=true,refreshes=0;
 const excluded:{txid:string;vout:number}[]=[];
 const swaps=new InMemoryAssetSwapRepository();
 const intents=new InputExclusions(()=>({operations:[],reservations:{inputs:excluded}}),swaps).share(durableSdkIntents(stored));
 const provider=new PinnedArkProvider({url:endpoint,signer:f.info.signerPubkey},()=>undefined,"fixture");
 const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:keys.bitcoin,walletMode:"hd",settlementConfig:false,operatorProvider:provider,indexerProvider:indexer,
  onchainProvider:new EsploraProvider(f.bitcoinURL),storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:intents}});
 const phases:string[]=[];
 let validating=false,validationQueries=0;
 const getContracts=wallet.contractRepository.getContractsPage.bind(wallet.contractRepository),settle=wallet.settle.bind(wallet);
 t.mock.method(wallet.contractRepository,"getContractsPage",async (...args:Parameters<typeof getContracts>)=>{
  if(validating&&args[0]?.type?.includes("boarding"))validationQueries++;return getContracts(...args);
 });
 t.mock.method(wallet,"settle",(...args:Parameters<typeof settle>)=>{
  assert.equal(validationQueries,1,"one fetched contract map validates all inputs and outputs");
  validating=false;return settle(...args);
 });
 provider.wallet=wallet;
 const maintenance=provider.maintenance=sdkMaintenance(wallet,raw,intents,{current:()=>current,allowed:()=>current,receiving:()=>false,
  chainTip:()=>wallet.onchainProvider.getChainTip(),changed:state=>phases.push(state.phase),refresh:async()=>{refreshes++;await (await wallet.getContractManager()).refreshVtxos({includeInactive:true,after:0});},exclusive:action=>Promise.resolve().then(()=>{
   if(interruption==="session changed in queue")current=false;
   validating=true;validationQueries=0;return action();
  })});
 try{
  if(interruption==="executor trade preparation"){
    await restoreExecutorFunds(wallet,{getInfo:async()=>executorFixtureInfo(f.info.signerPubkey)},()=>true);
    const manager=await wallet.getContractManager(),key=Buffer.from(await wallet.identity.xOnlyPublicKey()).toString("hex");
    const watch=(await manager.getContracts({type:["executor"]})).find(c=>c.params.template==="renewal"&&c.params.owner.slice(2)===key)!;
    await manager.updateContract(watch.script,{metadata:{...watch.metadata,delegationStatus:"active"}});
    assert.equal(await wallet.getAddress(),watch.address);
  }
  const address=await wallet.getAddress(),id=await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
  f.coins.find(c=>c.outpoint.txid===id)!.expiresAt=String(Math.floor(Date.now()/1000)+(interruption==="executor trade preparation"?12*3600:120));
  await (await wallet.getContractManager()).refreshVtxos({includeInactive:true,after:0});
  let reserved:string|undefined;
  if(interruption==="trade preparation"||interruption==="executor trade preparation"||interruption==="trade fee changed"||interruption==="trade fee unavailable"){
    const other=await f.fundVirtual(ArkAddress.decode(address).pkScript,6000);
    f.coins.find(c=>c.outpoint.txid===other)!.expiresAt=String(Math.floor(Date.now()/1000)+120);
    await (await wallet.getContractManager()).refreshVtxos({includeInactive:true,after:0});
    const points=new Set([id+":0"]),scope="fixture-trade:take:4";
    const progress:boolean[]=[];
    const prepare=(inputs:ReadonlySet<string>)=>maintenance.prepareTradeFunds(inputs,86400,scope,active=>progress.push(active));
    if(interruption==="trade fee changed"||interruption==="trade fee unavailable"){
      const getInfo=raw.getInfo.bind(raw);
      t.mock.method(raw,"getInfo",async()=>{
        if(validating&&interruption==="trade fee unavailable")throw new Error("Fixture fee service unavailable");
        const info=await getInfo();
        return validating?{...info,fees:{...info.fees,intentFee:{...info.fees.intentFee,offchainInput:"20.0"}}}:info;
      });
      await assert.rejects(prepare(points),/fee|quote/);
      assert.deepEqual(progress,[]);
      assert.equal(f.calls.register,0);
    }else{
      await prepare(points);
      assert.deepEqual(progress,[true,false]);
      const [batch]=await collectBatchRegistrations(stored);
      assert.deepEqual(batch.proofInputs.map(input=>input.txid),[id]);
      assert.equal(batch.state,"batch_succeeded");
      await prepare(new Set([other+":0"]));
      assert.deepEqual(progress,[true,false]);
      assert.equal(f.calls.register,1);
    }
    return;
  }
  if(interruption.startsWith("RFQ")){
    reserved=interruption==="RFQ disjoint"?await f.fundVirtual(ArkAddress.decode(address).pkScript,5000):id;
    await swaps.saveSwapRecord(fixtureSwap("lightning_send","saved-rfq","pending",{
      attempts:[{kind:"fund",inputs:interruption==="RFQ missing bindings"?[]:[{txid:reserved,vout:0}],transaction:{id:"cb".repeat(32),phase:"submit_attempted"}}] as CorridorSwapRecord["attempts"],
    }));
  }
  if(interruption==="late swap"||interruption==="late intent"){
    const save=stored.saveBatchRegistration.bind(stored);
    t.mock.method(stored,"saveBatchRegistration",async(intent:Parameters<typeof save>[0])=>{
      await save(intent);
      if(intent.state!=="waiting_for_batch"||intent.registrationId)return;
      if(interruption==="late intent")await save({...intent,proofTxId:"cc".repeat(32)});
      else{
        reserved=id;
        await swaps.saveSwapRecord(fixtureSwap("lightning_send","saved-rfq","pending",{
          attempts:[{kind:"fund",inputs:[{txid:id,vout:0}],transaction:{id:intent.proofTxId,phase:"submit_attempted"}}] as CorridorSwapRecord["attempts"],
        }));
      }
    });
  }
  if(interruption==="storage")t.mock.method(stored,"saveBatchRegistration",async()=>{throw new Error("fixture disk full");});
  if(interruption==="tip unavailable")f.bitcoinOutage(true);
  if(interruption==="market reserved")excluded.push({txid:id,vout:0});
  if(interruption==="storage after registration"||interruption==="forfeit storage"){
   const save=stored.saveBatchRegistration.bind(stored);
   t.mock.method(stored,"saveBatchRegistration",async(intent:Parameters<typeof stored.saveBatchRegistration>[0])=>{
    if(interruption==="storage after registration"&&intent.registrationId||interruption==="forfeit storage"&&intent.partialForfeits.length)
      throw new Error("fixture phase storage unavailable");
    await save(intent);
   });
  }
  if(interruption==="lost reply")f.loseRegisterReply(true);
  if(interruption==="stream disconnected")f.loseBatchStream();
  if(interruption==="session changed during persistence"||interruption==="session changed during forfeits"){
   const save=stored.saveBatchRegistration.bind(stored);
   t.mock.method(stored,"saveBatchRegistration",async (intent:Parameters<typeof stored.saveBatchRegistration>[0])=>{
    await save(intent);
    if(interruption==="session changed during persistence"&&intent.state==="waiting_for_batch"||
      interruption==="session changed during forfeits"&&intent.partialForfeits.length)current=false;
   });
  }
  if(interruption==="reserved"){
   const original=stored.getLockedVtxoOutpoints.bind(stored);
   t.mock.method(stored,"getLockedVtxoOutpoints",async()=>[...await original(),{txid:id,vout:0}]);
  }
  if(interruption==="closed session")current=false;
  if(interruption==="none"||interruption==="RFQ disjoint"){
   await maintenance.renew().catch(error=>{console.info(JSON.stringify({fixtureErrors:f.calls.errors}));throw error;});assert.equal(f.calls.register,1);assert.equal(refreshes,1);assert.ok(phases.includes("ready"));
   assert.equal((await collectBatchRegistrations(stored)).filter(i=>i.state==="batch_succeeded").length,1);
   if(reserved)assert.ok((await collectBatchRegistrations(stored)).every(intent=>intent.proofInputs.every(point=>point.txid!==reserved)),"renewal cannot use uncertain RFQ inputs");
  }else{
   if(["RFQ reserved","market reserved","reserved"].includes(interruption))
    assert.deepEqual(await maintenance.renew(),{stage:"No Ark funds are ready to renew yet."});
   else await assert.rejects(maintenance.renew());
   assert.equal(f.calls.register,["lost reply","storage after registration","forfeit storage","session changed during forfeits","stream disconnected"].includes(interruption)?1:0);
   if(interruption==="late swap"||interruption==="late intent"){
     const rows=await collectBatchRegistrations(stored);
     assert.equal(rows.filter(row=>row.state==="cancelled").length,1);
     assert.deepEqual(await intents.getLockedVtxoOutpoints(),[{txid:id,vout:0}],"only the unsent registration releases its claim");
   }
   if(interruption==="storage after registration")assert.equal(f.calls.confirm,0);
   if(interruption==="forfeit storage")assert.equal(f.calls.finalize,0);
   if(interruption==="session changed during forfeits")assert.equal(f.calls.finalize,0);
   if(interruption==="lost reply"){
    const pending=await collectBatchRegistrations(stored);assert.equal(pending.length,1);assert.notEqual(pending[0].state,"cancelled");
    assert.ok((await intents.getLockedVtxoOutpoints()).some(p=>p.txid===id));
    assert.deepEqual(await maintenance.renew(),{stage:"No Ark funds are ready to renew yet."});
    assert.equal(f.calls.register,1);
   }
  }
  if(reserved)assert.equal((await swaps.getSwapRecord("saved-rfq") as CorridorSwapRecord)?.attempts?.[0].transaction.phase,"submit_attempted","maintenance cannot resolve or release the saved attempt");
  assert.equal(f.calls.abort,0);assert.equal(f.calls.submitArk,0);assert.equal(f.calls.finalizeArk,0);
 }finally{current=false;await maintenance.close();await wallet.dispose();await f.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

for(const stop of ["pause","close"] as const)
test(`SDK maintenance starts once and rejects a held boarding callback after ${stop}`,{timeout:15000},async t=>{
 const f=await boardingFixture(),keys=deriveKeys(newPhrase()),endpoint=f.bitcoinURL.replace(/\/api$/,"");
 const repository=new InputExclusions(()=>undefined).share(durableSdkIntents(new InMemoryBatchRegistrationRepository()));
 const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:keys.bitcoin,walletMode:"hd",settlementConfig:false,
  operatorProvider:new RestOperatorProvider(endpoint),indexerProvider:new RestIndexerProvider(endpoint),onchainProvider:new EsploraProvider(f.bitcoinURL),
  storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:repository}});
 let release!:()=>void,entered!:()=>void,receiving=true,startupReads=0,publications=0;
 const read=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
 t.mock.method(wallet,"getBoardingUtxosForSigners",async()=>{entered();await held;return [];});
 t.mock.method(VtxoManager.prototype,"getRecoverableBalance",async()=>{startupReads++;return {recoverable:0n,subdust:0n,includesSubdust:false,vtxoCount:0};});
 const owner=sdkMaintenance(wallet,wallet.arkProvider,repository,{current:()=>true,allowed:()=>true,receiving:()=>receiving,
  changed:()=>{publications++;},boardingChanged:()=>{publications++;},refresh:async()=>{},
  chainTip:()=>wallet.onchainProvider.getChainTip(),exclusive:action=>action()});
 try{
  assert.equal(owner.started,false);owner.start();await read;
  for(let i=0;i<100;i++){assert.equal(owner.started,true);owner.start();}
  assert.equal(startupReads,1);
  if(stop==="pause")receiving=false;
  const closed=owner.close();release();await closed;
  assert.equal(publications,0);assert.equal(f.calls.register,0);
 }finally{release();await owner.close();await wallet.dispose();await f.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("SDK balances converge across partial executor discovery, spent inputs and observed replacements",{timeout:45000},async()=>{
 const f=await boardingFixture(),keys=deriveKeys(newPhrase()),endpoint=f.bitcoinURL.replace(/\/api$/,"");
 const repository=new InMemoryWalletRepository();
 const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:keys.bitcoin,walletMode:"hd",settlementConfig:false,
  operatorProvider:new RestOperatorProvider(endpoint),indexerProvider:new RestIndexerProvider(endpoint),onchainProvider:new EsploraProvider(f.bitcoinURL),
  storage:{walletRepository:repository,contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryBatchRegistrationRepository()}});
 try{
  const snapshot=async()=>{
   const bitcoin=f.calls.bitcoin;
   const value=await arkSnapshot(wallet);
   assert.equal(f.calls.bitcoin,bitcoin,"balance convergence remains Ark-only");
   return value;
  };
  const descriptors=await HDDescriptorProvider.create(keys.bitcoin,repository);
  const owner=Uint8Array.from([2,...deriveDescriptorLeafPubKey(descriptors.materializeDescriptorAt(3))]);
  const delegated=executorFixtureScript(owner,f.info.signerPubkey,1000);
  const ordinary=ArkAddress.decode(await wallet.getAddress()).pkScript;
  const ordinaryID=await f.fundVirtual(ordinary,11000),delegatedID=await f.fundVirtual(delegated.pkScript,7000);
  await assert.rejects(restoreExecutorFunds(wallet,{getInfo:async()=>{throw new Error("fixture executor unavailable");}},()=>true),/fixture executor unavailable/);
  const partial=await snapshot();
  assert.equal(partial.totalSats,"11000");assert.equal(partial.availableSats,"11000");
  await restoreExecutorFunds(wallet,{getInfo:async()=>executorFixtureInfo(f.info.signerPubkey)},()=>true);
  const complete=await snapshot();
  assert.equal(complete.totalSats,"18000");assert.equal(complete.availableSats,"18000");
  // Renewal selection and the held sale path both supply annotated inputs.
  const spendable=await wallet.getSpendableVtxos({genericallySpendableOnly:true,requireSynced:true,maxSyncAgeMs:0,withRecoverable:false});
  const raw=await wallet.indexerProvider.getVtxos({outpoints:[{txid:delegatedID,vout:0}]});
  const [held]=await (await wallet.getContractManager()).annotateVtxos(raw.vtxos);
  assert.ok(delegated.operatorKeyTweaks.length);
  assert.deepEqual(spendable.find(c=>c.txid===delegatedID)?.operatorKeyTweaks,delegated.operatorKeyTweaks);
  assert.deepEqual(held.operatorKeyTweaks,delegated.operatorKeyTweaks);
  const oldOrdinary=f.coins.find(coin=>coin.outpoint.txid===ordinaryID)!,oldDelegate=f.coins.find(coin=>coin.outpoint.txid===delegatedID)!;
  // Provider observations of replacement outputs must retire old spent inputs,
  // including isSpent without a spend txid. No local renewal is dispatched here.
  oldOrdinary.isSpent=true;oldDelegate.isSwept=true;
  await f.fundVirtual(ordinary,11000);
  const manager=await wallet.getContractManager();
  await manager.refreshVtxos({includeInactive:true,after:0});
  const swept=await snapshot();
  assert.equal(swept.totalSats,"18000");assert.equal(swept.availableSats,"11000");assert.equal(swept.recoverableSats,"7000");
  oldDelegate.isSpent=true;
  await f.fundVirtual(delegated.pkScript,7000);
  await manager.refreshVtxos({includeInactive:true,after:0});
  const renewed=await snapshot();
  assert.equal(renewed.totalSats,"18000");assert.equal(renewed.availableSats,"18000");
  assert.equal(renewed.recoverableSats,"0");assert.equal(renewed.reservedSats,"0");
  assert.equal(f.calls.register+f.calls.submitArk+f.calls.finalizeArk,0);
 }finally{await wallet.dispose();await f.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

for(const failure of ["none","lost registration","local storage","changed consent"] as const)
test(`ordinary SDK cooperative withdrawal: ${failure}`,async t=>{
 const f=await boardingFixture(),keys=deriveKeys(newPhrase()),endpoint=f.bitcoinURL.replace(/\/api$/,"");
 const raw=new RestOperatorProvider(endpoint),stored=new InMemoryBatchRegistrationRepository(),repository=new InputExclusions(()=>undefined).share(durableSdkIntents(stored));
 const provider=new PinnedArkProvider({url:endpoint,signer:f.info.signerPubkey},()=>undefined,"fixture");
 const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:keys.bitcoin,walletMode:"hd",settlementConfig:false,operatorProvider:provider,
  indexerProvider:new RestIndexerProvider(endpoint),onchainProvider:new EsploraProvider(f.bitcoinURL),
  storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:repository}});
 try{
  const {prepareWithdrawal,sdkWithdrawal}=await import("../src/wallet/withdrawal");
  await f.fundVirtual(ArkAddress.decode(await wallet.getAddress()).pkScript,42000);
  const destination=(await OnchainWallet.create(keys.bitcoin,"mutinynet",wallet.onchainProvider)).address;
  const plan=await prepareWithdrawal(wallet,destination,"20000");
  provider.wallet=wallet;
  const owner=provider.maintenance=sdkMaintenance(wallet,raw,repository,{current:()=>true,allowed:()=>true,receiving:()=>false,
   changed:()=>{throw new Error("withdrawal must not publish renewal progress");},refresh:async()=>{},
   chainTip:()=>wallet.onchainProvider.getChainTip(),exclusive:action=>action()});
  if(failure==="lost registration")f.loseRegisterReply(true);
  if(failure==="local storage")t.mock.method(stored,"saveBatchRegistration",async()=>{throw new Error("fixture storage unavailable");});
  if(failure==="changed consent")plan.params.outputs[0].amount++;
  if(failure!=="none"){
   await assert.rejects(owner.withdraw(plan));
   assert.equal(f.calls.register,failure==="lost registration"?1:0);
   assert.equal(f.calls.finalize,0);
   if(failure==="lost registration"){
    const saved=await sdkWithdrawal(wallet,repository,wallet.onchainProvider);
    assert.equal(saved?.phase,"paused");assert.equal(saved?.amount,"20000");
    assert.ok((await repository.getLockedVtxoOutpoints()).length);
    await assert.rejects(assertSdkOutpointsUnlocked(plan.params.inputs.map(({txid,vout})=>({txid,vout})),repository),/saved SDK settlement/);
    await assert.rejects(owner.withdraw(plan));assert.equal(f.calls.register,1);
   }
  }else{
   let commitmentAtDispatch:string|undefined;
   const sendForfeits=raw.submitSignedForfeitTxs.bind(raw);
   t.mock.method(raw,"submitSignedForfeitTxs",async(...args:Parameters<typeof sendForfeits>)=>{
    const [intent]=await collectBatchRegistrations(stored);
    commitmentAtDispatch=intent?.commitmentTransactionId;
    assert.match(commitmentAtDispatch??"",/^[0-9a-f]{64}$/);
    return sendForfeits(...args);
   });
   const id=await owner.withdraw(plan).catch(error=>{console.info(JSON.stringify({fixture:"native withdrawal",calls:f.calls,cause:error.cause?.message}));throw error;});
   const saved=await sdkWithdrawal(wallet,repository,wallet.onchainProvider,id);
   assert.equal(saved?.txid,commitmentAtDispatch);
   assert.equal(saved?.amount,"20000");assert.equal(saved?.phase,"confirmed");
   assert.equal(f.calls.register,1);assert.equal(f.calls.finalize,1);assert.equal(f.calls.abort,0);
  }
 }finally{await provider.maintenance?.close();await wallet.dispose();await f.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

async function conversionFixture(){
 const f=await boardingFixture(),phrase=newPhrase(),keys=deriveKeys(phrase),endpoint=f.bitcoinURL.replace(/\/api$/,"");
 const raw=new RestOperatorProvider(endpoint),stored=new InMemoryBatchRegistrationRepository(),walletRepository=new InMemoryWalletRepository(),contracts=new InMemoryContractRepository();
 const session={current:true,enabled:true,states:[] as NonNullable<import("../src/wallet/types").WalletState["conversion"]>[],inputs:[] as {txid:string;vout:number}[],queued:undefined as (()=>Promise<void>)|undefined,settled:()=>{}};
 const intents=new InputExclusions(()=>({operations:[],reservations:{inputs:session.inputs}})).share(durableSdkIntents(stored));
 let refreshing:Promise<unknown>|undefined;
 const provider=new PinnedArkProvider({url:endpoint,signer:f.info.signerPubkey},()=>undefined,"fixture");
 const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:keys.bitcoin,walletMode:"hd",settlementConfig:false,operatorProvider:provider,indexerProvider:new RestIndexerProvider(endpoint),
  onchainProvider:new EsploraProvider(f.bitcoinURL),storage:{walletRepository,contractRepository:contracts,intentRepository:intents}});
 const done=deferred();
 session.settled=done.resolve;
 provider.wallet=wallet;
 const owner=provider.maintenance=sdkMaintenance(wallet,raw,intents,{current:()=>session.current,allowed:()=>session.current,receiving:()=>session.enabled,
  changed:()=>{},conversionChanged:next=>session.states.push(next),refresh:()=>refreshing=arkSnapshot(wallet),settled:()=>session.settled(),
  chainTip:()=>wallet.onchainProvider.getChainTip(),exclusive:async action=>{await session.queued?.();return action();}});
 await wallet.getAddress();const address=await wallet.getBoardingAddress();const deposit=await f.deposit(address,42000);
 await (await wallet.getContractManager()).refreshVtxos({includeInactive:true,after:0});
 f.info.fees.intentFee.onchainInput="100.0";
 return {f,raw,phrase,keys,wallet,stored,intents,walletRepository,contracts,owner,session,done,deposit,address,endpoint,
  async close(){session.current=false;await owner.close();await refreshing?.catch(()=>{});await wallet.dispose();await f.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}};
}

for(const active of [false,true])test(`ordinary conversion with a ${active?"live":"restored"} executor boarding deposit`,{timeout:20000},async()=>{
 const h=await conversionFixture();
 try{
  const info=await h.wallet.getOperatorInfo();
  const contracts=await watchExecutorContracts(h.wallet,executorFixtureInfo(info.signerPubkey),{
   renewalWindow:1800,maxFee:1000,exitDelay:timelockToSequence({type:"seconds",value:info.unilateralExitDelay}),
   boardingExitDelay:timelockToSequence({type:"seconds",value:info.boardingExitDelay}),
  },active?{template:"boarding",status:"active"}:undefined);
  const script=ExecutorContractHandler.createScript(contracts.find(c=>c.params.template==="boarding")!.params);
  const other=await h.f.deposit(script.onchainAddress(h.wallet.network),5000);
  await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
  assert.equal(review.gross,active?"42000":"47000");
  assert.equal(review.inputs.some(i=>i.outpoint===`${other.txid}:${other.vout}`),!active);
  await h.owner.conversion("send",review.id);await h.done.promise;
  const completed=h.session.states.at(-1)!;
  assert.equal(completed.phase,"completed");
  assert.equal(h.f.calls.finalize,1);
  const reader=walletActivityReader(h.keys.accountID,arkHistory(h.wallet),()=>({operations:[]}));
  try{
   const {items}=await reader.read({account:h.keys.accountID,ids:[]});
   const receipt=items.find(row=>row.id===completed.id);
   assert.equal(receipt?.kind,"Bitcoin boarding");
   assert.equal(receipt.amount,active?41900:46800);
  }finally{reader.close();}
 }finally{await h.close();}
});

for(const mode of ["approved","changed fee","changed inputs","expired review","cancelled","paused","lost reply","storage","reserved","session replaced"] as const)
test(`SDK fee-reviewed Bitcoin conversion: ${mode}`,{timeout:45000},async t=>{
 const h=await conversionFixture();
 try{
  await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
  assert.equal(review.gross,"42000");assert.equal(review.fee,"100");assert.equal(review.net,"41900");assert.equal(review.inputs.length,1);
  assert.equal(h.f.calls.register,0);assert.equal((await collectBatchRegistrations(h.stored)).length,0,"unsigned review is not an operation");
  if(mode==="changed fee")h.f.info.fees.intentFee.onchainInput="200.0";
  if(mode==="changed inputs")await h.f.deposit(h.address,1000);
  if(mode==="expired review"){const now=Date.now();t.mock.method(Date,"now",()=>now+31000);}
  if(mode==="cancelled"){
   await h.owner.conversion("cancel");await assert.rejects(h.owner.conversion("send",review.id));assert.equal(h.f.calls.register,0);return;
  }
  if(mode==="paused")h.session.enabled=false;
  if(mode==="lost reply")h.f.loseRegisterReply(true);
  if(mode==="storage")t.mock.method(h.stored,"saveBatchRegistration",async()=>{throw new Error("fixture storage unavailable");});
  if(mode==="reserved")h.session.inputs.push({txid:h.deposit.txid,vout:h.deposit.vout});
  if(mode==="session replaced")h.session.current=false;
  if(mode==="session replaced"){await assert.rejects(h.owner.conversion("send",review.id));assert.equal(h.f.calls.register,0);return;}
  await h.owner.conversion("send",review.id);await h.done.promise;
  const state=h.session.states.at(-1)!;
  if(mode==="approved"){
   assert.equal(state.phase,"completed");assert.equal(state.review?.fee,"100");assert.ok(state.id);
   assert.equal(h.f.calls.register,1);assert.equal(h.f.calls.finalize,1);
   const [saved]=await collectBatchRegistrations(h.stored);assert.equal(saved.proofTxId,state.id);assert.equal(saved.state,"batch_succeeded");
   await assert.rejects(h.owner.conversion("send",review.id));assert.equal(h.f.calls.register,1);
  }else if(mode==="lost reply"){
   assert.equal(state.phase,"paused");assert.ok(state.id);assert.equal(h.f.calls.register,1);assert.equal(h.f.calls.finalize,0);
   const before=JSON.stringify(await collectBatchRegistrations(h.stored));
   await h.owner.conversion("inspect");assert.equal(h.session.states.at(-1)!.id,state.id);
   assert.equal(h.session.states.at(-1)!.review?.net,"41900");
   await assert.rejects(h.owner.conversion("review"));await assert.rejects(h.owner.conversion("send",review.id));
   assert.equal(JSON.stringify(await collectBatchRegistrations(h.stored)),before);assert.equal(h.f.calls.register,1);
   assert.ok((await h.intents.getLockedVtxoOutpoints()).some(point=>point.txid===h.deposit.txid));
  }else{
   assert.equal(h.f.calls.register,0);assert.equal(h.f.calls.finalize,0);
   if(["changed fee","changed inputs","expired review"].includes(mode)){
    assert.equal(state.phase,"review");assert.notEqual(state.review?.id,review.id);
    if(mode==="changed fee")assert.equal(state.review?.fee,"200");
    if(mode==="changed inputs")assert.equal(state.review?.inputs.length,2);
   }else assert.equal(state.phase,"paused");
  }
  assert.equal(h.f.calls.abort,0);
 }finally{await h.close();}
});

 test("fee-reviewed conversion restores exact uncertainty using fresh SDK storage and signer",{timeout:45000},async()=>{
 const h=await conversionFixture();let restored:Wallet|undefined,restoredOwner:ReturnType<typeof sdkMaintenance>|undefined;
 const restoredKeys=deriveKeys(h.phrase);
 try{
  await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
  h.f.loseRegisterReply(true);await h.owner.conversion("send",review.id);await h.done.promise;
  const saved=structuredClone(await collectBatchRegistrations(h.stored)),id=h.session.states.at(-1)!.id;
  assert.equal(saved.length,1);assert.ok(id);assert.equal(h.f.calls.register,1);
  h.session.current=false;await h.owner.close();await h.wallet.dispose();
  h.keys.recovery.fill(0);h.keys.coordination.fill(0);h.keys.lifecycles.fill(0);
  assert.notEqual(restoredKeys.bitcoin,h.keys.bitcoin);
  // Exact SDK records may come from a device backup. A phrase alone does not
  // recreate this lost-response authorization or its signing session.
  const freshStore=new InMemoryBatchRegistrationRepository();for(const intent of saved)await freshStore.saveBatchRegistration(intent);
  const imported=structuredClone(await collectBatchRegistrations(freshStore));
  const fresh=new InputExclusions(()=>undefined).share(durableSdkIntents(freshStore)),states:NonNullable<import("../src/wallet/types").WalletState["conversion"]>[]=[];
  const raw=new RestOperatorProvider(h.endpoint);
  let deleteRequests=0;
  raw.deleteIntent=async()=>{deleteRequests++;};
  const provider=new PinnedArkProvider({url:h.endpoint,signer:h.f.info.signerPubkey},()=>undefined,"fixture");
  restored=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:restoredKeys.bitcoin,walletMode:"hd",settlementConfig:false,
   operatorProvider:provider,indexerProvider:new RestIndexerProvider(h.endpoint),onchainProvider:new EsploraProvider(h.f.bitcoinURL),
   storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:fresh}});
  await restored.getAddress();assert.equal(await restored.getBoardingAddress(),h.address);
  provider.wallet=restored;
  restoredOwner=provider.maintenance=sdkMaintenance(restored,raw,fresh,{current:()=>true,allowed:()=>true,receiving:()=>true,
   changed:()=>{},conversionChanged:value=>states.push(value),refresh:async()=>{},exclusive:action=>action(),chainTip:()=>restored!.onchainProvider.getChainTip()});
  await restoredOwner.conversion("inspect");assert.equal(states.at(-1)!.id,id);assert.equal(states.at(-1)!.review?.fee,"100");assert.equal(states.at(-1)!.phase,"paused");
  const {deleteProof,deleteProofMessage}=saved[0];
  await assert.rejects(restoredOwner.provider.deleteIntent({proof:Buffer.from(deleteProof,"hex").toString("base64"),message:JSON.parse(deleteProofMessage)}),/provider completion\/cancellation evidence/);
  await assert.rejects(restoredOwner.conversion("review"));await assert.rejects(restoredOwner.conversion("send",id));
  assert.ok((await fresh.getLockedVtxoOutpoints()).some(point=>point.txid===h.deposit.txid));
  await assertSdkOutpointsUnlocked([{txid:"dd".repeat(32),vout:0}],fresh);
  assert.equal(h.f.calls.register,1);assert.equal(h.f.calls.finalize,0);assert.equal(h.f.calls.abort,0);
  assert.equal(deleteRequests,0,"an empty delete reply could not prove this registration was cancelled");
  assert.deepEqual(await collectBatchRegistrations(freshStore),imported,"inspection neither rewrites the attempt nor creates a replacement");
 }finally{await restoredOwner?.close();await restored?.dispose();await h.close();restoredKeys.recovery.fill(0);restoredKeys.coordination.fill(0);restoredKeys.lifecycles.fill(0);}
});

for(const stop of ["cancel","session","pause"] as const)
test(`queued fee conversion rechecks ${stop} before any disclosure`,async()=>{
 const h=await conversionFixture(),entered=deferred(),gate=deferred();
 try{
  await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
  h.session.queued=async()=>{entered.resolve();await gate.promise;};
  await h.owner.conversion("send",review.id);await entered.promise;
  if(stop==="cancel")await h.owner.conversion("cancel");
  if(stop==="session")h.session.current=false;
  if(stop==="pause")h.session.enabled=false;
  gate.resolve();await h.done.promise;
  assert.equal(h.f.calls.register,0);assert.equal(h.f.calls.finalize,0);assert.equal(h.f.calls.abort,0);
  assert.equal((await collectBatchRegistrations(h.stored)).length,0);
 }finally{gate.resolve();await h.close();}
});

for(const stop of ["pause","cancel","expiry","session","failed cleanup","changed record"] as const)
test(`conversion abort after durable marker never strands proven-unsent inputs: ${stop}`,async t=>{
 const h=await conversionFixture(),entered=deferred(),gate=deferred(),save=h.stored.saveBatchRegistration.bind(h.stored);
 let captured:import("@arkade-os/sdk").BatchRegistration|undefined;
 t.mock.method(h.stored,"saveBatchRegistration",async(intent:import("@arkade-os/sdk").BatchRegistration)=>{
  if(stop==="failed cleanup"&&intent.state==="cancelled")throw new Error("fixture cancellation commit unavailable");
  await save(intent);
  if(intent.state==="waiting_for_batch"&&!intent.registrationId&&!captured){captured=structuredClone(intent);entered.resolve();await gate.promise;}
 });
 try{
  await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
  await h.owner.conversion("send",review.id);await entered.promise;
  assert.equal((await h.intents.getLockedVtxoOutpoints()).length,1);
  if(stop==="cancel")await h.owner.conversion("cancel");
  else if(stop==="expiry"){const now=Date.now();t.mock.method(Date,"now",()=>now+31000);}
  else if(stop==="session")h.session.current=false;
  else h.session.enabled=false;
  if(stop==="changed record")await save({...captured!,registrationId:"different-registration"});
  gate.resolve();await h.done.promise;
  assert.equal(h.f.calls.register,0);assert.equal(h.f.calls.abort,0);assert.equal(h.f.calls.finalize,0);
  const [saved]=await collectBatchRegistrations(h.stored);
  assert.equal(saved.proofTxId,captured!.proofTxId);assert.equal(saved.registerProof,captured!.registerProof);
  const retained=stop==="failed cleanup"||stop==="changed record";
  assert.equal((await h.intents.getLockedVtxoOutpoints()).length,retained?1:0);
  assert.equal(saved.state,retained?"waiting_for_batch":"cancelled");
  assert.equal(typeof (saved as import("../src/wallet/withdrawal").ObservedIntent).unsubmitted,retained?"undefined":"string","only this invocation's proven pre-transport cleanup records local non-submission");
  if(retained){assert.equal(h.session.states.at(-1)!.id,saved.proofTxId,"failed cleanup must expose its exact retained intent ID");assert.equal(h.session.states.at(-1)!.unsubmitted,stop==="failed cleanup"?true:undefined);}
  else if(stop!=="session")assert.equal(h.session.states.at(-1)!.id,undefined,"local non-dispatch is not provider uncertainty");
  if(stop==="pause"||stop==="cancel"){
   h.session.enabled=true;await h.owner.conversion("review");const next=h.session.states.at(-1)!.review!,done=deferred();
   h.session.settled=done.resolve;await h.owner.conversion("send",next.id);await done.promise;
   assert.equal(h.session.states.at(-1)!.phase,"completed");assert.equal(h.f.calls.register,1);assert.equal(h.f.calls.finalize,1);
   assert.equal((await collectBatchRegistrations(h.stored)).find(intent=>intent.proofTxId===saved.proofTxId)!.state,"cancelled");
  }
 }finally{gate.resolve();await h.close();}
});

test("automatic zero-fee conversion replaces only overlapping paid review with actual completed terms",async()=>{
 const h=await conversionFixture();
 try{
  await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
  h.f.info.fees.intentFee.onchainInput="0.0";h.owner.start();await h.done.promise;
  const [saved]=await collectBatchRegistrations(h.stored);assert.equal(saved.state,"batch_succeeded");
  const state=h.session.states.at(-1)!;
  assert.equal(state.phase,"completed");assert.equal(state.id,saved.proofTxId);assert.equal(state.review?.fee,"0");assert.equal(state.review?.net,"42000");
  await h.owner.conversion("cancel");assert.equal(h.session.states.at(-1),state,"a delayed close cannot restore the completed review");
  await assert.rejects(h.owner.conversion("send",review.id));assert.equal(h.f.calls.register,1);assert.equal(h.f.calls.finalize,1);
 }finally{await h.close();}
});

for(const scenario of ["needs review","disjoint review","unknown attempt","late review","late inspection"] as const)
test(`automatic conversion reconciles current selection: ${scenario}`,{timeout:90000},async t=>{
 const h=await conversionFixture(),gate=deferred(),entered=deferred();
 let late:Promise<unknown>|undefined;
 try{
  if(scenario==="needs review"){
   h.owner.start();await h.done.promise;
   assert.equal(h.session.states.at(-1)!.phase,"needs_review");
   h.f.info.fees.intentFee.onchainInput="0.0";
   // Reuse the next public SDK manager poll and its existing backoff.
  }else if(scenario==="late review"){
   const read=h.raw.getInfo.bind(h.raw);let held=false;
   t.mock.method(h.raw,"getInfo",async()=>{const info=structuredClone(await read());if(!held){held=true;entered.resolve();await gate.promise;}return info;});
   late=h.owner.conversion("review");await entered.promise;
   h.f.info.fees.intentFee.onchainInput="0.0";h.owner.start();await h.done.promise;
   const completed=h.session.states.at(-1)!;assert.equal(completed.phase,"completed");
   gate.resolve();await late;assert.equal(h.session.states.at(-1),completed);
   await assert.rejects(h.owner.conversion("review"),/no confirmed, unreserved Bitcoin deposits/);
   assert.equal(h.f.calls.register,1);assert.equal(h.f.calls.finalize,1);return;
  }else{
   await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
   h.f.loseRegisterReply(true);await h.owner.conversion("send",review.id);await h.done.promise;
   const unknown=h.session.states.at(-1)!;assert.equal(unknown.phase,"paused");assert.ok(unknown.id);
   h.f.loseRegisterReply(false);const second=await h.f.deposit(h.address,1000);
   if(scenario==="late inspection"){
    const read=h.intents.getBatchRegistrationsPage.bind(h.intents);let held=false;
    t.mock.method(h.intents,"getBatchRegistrationsPage",async(...[filter,page]:Parameters<typeof read>)=>{const result=await read(filter,page);if(!held&&filter?.states){held=true;entered.resolve();await gate.promise;}return result;});
    late=h.owner.conversion("inspect");await entered.promise;await h.owner.conversion("review");
    const selected=h.session.states.at(-1)!;assert.equal(selected.phase,"review");assert.equal(selected.review!.gross,"1000");
    gate.resolve();await late;assert.equal(h.session.states.at(-1),selected);return;
   }
   if(scenario==="disjoint review")await h.owner.conversion("review");
   const selected=h.session.states.at(-1)!;
   if(scenario==="disjoint review"){
    // A second reserved deposit remains outside an automatic batch. A review
    // on it must not be invalidated by unrelated SDK maintenance.
    assert.equal(selected.review?.gross,"1000");
    h.session.inputs.push({txid:second.txid,vout:second.vout});
    await h.f.fundVirtual(ArkAddress.decode(await h.wallet.getAddress()).pkScript,5000);
    const ordinary=h.f.coins.find(coin=>!coin.isSpent&&coin.amount==="5000")!;ordinary.expiresAt=String(Math.floor(Date.now()/1000)+120);
    await (await h.wallet.getContractManager()).refreshVtxos({includeInactive:true,after:0});
    await h.owner.renew();assert.equal(h.session.states.at(-1),selected);return;
   }
   const done=deferred();h.session.settled=done.resolve;h.f.info.fees.intentFee.onchainInput="0.0";h.owner.start();await done.promise;
   assert.equal(h.session.states.at(-1),unknown,"a different unresolved intent stays visible");
   assert.ok((await h.intents.getLockedVtxoOutpoints()).some(point=>point.txid===h.deposit.txid));
   assert.equal(h.f.calls.register,2);assert.equal(h.f.calls.finalize,1);return;
  }
  // Wait only for the existing SDK poll after the zero-fee quote becomes current.
  const completed=deferred();h.session.settled=completed.resolve;await completed.promise;
  assert.equal(h.session.states.at(-1)!.review?.fee,"0");assert.equal(h.f.calls.register,1);
 }finally{gate.resolve();await late?.catch(()=>{});await h.close();}
});

for(const lostReply of [false,true])test(`conversion keeps one reviewed SDK plan when equal inputs reorder: lost reply ${lostReply}`,async t=>{
 const h=await conversionFixture();
 try{
  await h.f.deposit(h.address,5000);await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
  const read=h.wallet.getBoardingUtxosForSigners.bind(h.wallet);let reordered=false;
  t.mock.method(h.wallet,"getBoardingUtxosForSigners",async(...args:Parameters<typeof read>)=>
   (await read(...args)).map(group=>{
    if(group.coins.length===2)reordered=true;
    return {...group,coins:[...group.coins].reverse()};
   }));
  h.f.loseRegisterReply(lostReply);await h.owner.conversion("send",review.id);await h.done.promise;
  assert.ok(reordered,"the SDK must read both deposits again after review");
  const result=h.session.states.at(-1)!;
  assert.equal(h.f.calls.register,1);assert.equal(h.f.calls.finalize,lostReply?0:1);
  assert.equal(result.phase,lostReply?"paused":"completed");assert.equal(result.review?.gross,"47000");assert.equal(result.review?.fee,"200");
  const [saved]=await collectBatchRegistrations(h.stored);assert.deepEqual(saved.proofInputs.map(p=>`${p.txid}:${p.vout}`),review.inputs.map(p=>p.outpoint));
  if(lostReply){const exact=structuredClone(saved);await assert.rejects(h.owner.conversion("send",review.id));assert.deepEqual((await collectBatchRegistrations(h.stored))[0],exact);}
 }finally{await h.close();}
});

for(const loseSecond of [false,true])test(`new paid conversion preserves an older uncertain SDK attempt: second reply lost ${loseSecond}`,async()=>{
 const h=await conversionFixture();
 try{
  await h.owner.conversion("review");h.f.loseRegisterReply(true);await h.owner.conversion("send",h.session.states.at(-1)!.review!.id);await h.done.promise;
  const oldID=h.session.states.at(-1)!.id!,[old]=structuredClone(await collectBatchRegistrations(h.stored));
  await h.f.deposit(h.address,5000);h.f.loseRegisterReply(loseSecond);await h.owner.conversion("inspect",oldID);
  await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
  assert.equal(review.gross,"5000");assert.equal(review.net,"4900");assert.equal(review.inputs.length,1);
  const next=deferred();h.session.settled=next.resolve;await h.owner.conversion("send",review.id);await next.promise;
  const result=h.session.states.at(-1)!;assert.equal(result.phase,loseSecond?"paused":"completed");const newID=result.id!;assert.notEqual(newID,oldID);
  await h.owner.conversion("inspect",oldID);assert.equal(h.session.states.at(-1)!.id,oldID);assert.equal(h.session.states.at(-1)!.review?.gross,"42000");
  if(loseSecond){
   await h.owner.conversion("inspect",newID);await h.owner.conversion("inspect");
   assert.equal(h.session.states.at(-1)!.id,newID,"a background lookup keeps the selected receipt");
  }
  assert.deepEqual((await collectBatchRegistrations(h.stored)).find(row=>row.proofTxId===oldID),old);
  assert.ok((await h.intents.getLockedVtxoOutpoints()).some(point=>point.txid===h.deposit.txid));
  assert.equal(h.f.calls.register,2);assert.equal(h.f.calls.finalize,loseSecond?0:1);assert.equal(h.f.calls.abort,0);
 }finally{await h.close();}
});

for(const timing of ["before lookup","during lookup","cancelled","newer review"] as const)
test(`opening a saved conversion during an automatic fee check: ${timing}`,{timeout:45000},async t=>{
 const h=await conversionFixture(),entered=deferred(),gate=deferred(),checked=deferred();
 const reading=deferred(),resume=deferred();
 try{
  await h.owner.conversion("review");h.f.loseRegisterReply(true);
  await h.owner.conversion("send",h.session.states.at(-1)!.review!.id);await h.done.promise;
  const oldID=h.session.states.at(-1)!.id!;
  assert.ok(oldID);
  await h.f.deposit(h.address,5000);await h.owner.conversion("review");
  assert.equal(h.session.states.at(-1)!.review?.gross,"5000");
  h.session.queued=async()=>{entered.resolve();await gate.promise;};
  h.session.settled=checked.resolve;
  if(timing==="during lookup"){
   const read=h.intents.getBatchRegistrationsPage.bind(h.intents);
   t.mock.method(h.intents,"getBatchRegistrationsPage",async(...args:Parameters<typeof read>)=>{
    const result=await read(...args);reading.resolve();await resume.promise;return result;
   },{times:1});
  }else{h.owner.start();await entered.promise;}
  await h.owner.conversion("cancel");
  const opening=h.owner.conversion("inspect",oldID);
  if(timing==="during lookup"){await reading.promise;h.owner.start();await entered.promise;resume.resolve();}
  if(timing==="cancelled")await h.owner.conversion("cancel");
  const newer=timing==="newer review"?h.owner.conversion("review"):undefined;
  gate.resolve();await checked.promise;await opening;await newer;
  const selected=h.session.states.at(-1)!;
  if(timing==="cancelled")assert.equal(selected.phase,"needs_review");
  else if(timing==="newer review"){assert.equal(selected.phase,"review");assert.equal(selected.review?.gross,"5000");}
  else{assert.equal(selected.id,oldID);assert.equal(selected.phase,"paused");assert.equal(selected.review?.gross,"42000");}
  assert.ok((await h.intents.getLockedVtxoOutpoints()).some(p=>p.txid===h.deposit.txid));
  assert.equal(h.f.calls.register,1);assert.equal(h.f.calls.finalize,0);assert.equal(h.f.calls.abort,0);
 }finally{resume.resolve();gate.resolve();await h.close();}
});

test("conversion review waits for the existing automatic fee check without losing the action",async()=>{
 const h=await conversionFixture(),entered=deferred(),gate=deferred();
 try{
  h.session.queued=async()=>{entered.resolve();await gate.promise;};h.owner.start();await entered.promise;
  const review=h.owner.conversion("review");await Promise.resolve();
  assert.equal(h.f.calls.register,0);gate.resolve();await review;
  assert.equal(h.session.states.at(-1)?.phase,"review");assert.equal(h.session.states.at(-1)?.review?.fee,"100");
  assert.equal(h.f.calls.register,0);assert.equal(h.f.calls.finalize,0);
 }finally{gate.resolve();await h.close();}
});

for(const change of ["fee","closed review","session"] as const)
test(`conversion approval waits for automatic fee checking and rechecks ${change}`,async()=>{
 const h=await conversionFixture(),entered=deferred(),gate=deferred();
 let sending:Promise<void>|undefined;
 try{
  await h.owner.conversion("review");const review=h.session.states.at(-1)!.review!;
  h.session.queued=async()=>{entered.resolve();await gate.promise;};h.owner.start();await entered.promise;
  let result:{error?:unknown}|undefined;
  const outcome=():typeof result=>result;
  sending=h.owner.conversion("send",review.id).then(()=>{result={};},error=>{result={error};});
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(outcome(),undefined,"approval waits for the existing owner without another attempt");
  assert.equal(h.f.calls.register,0);
  if(change==="fee")h.f.info.fees.intentFee.onchainInput="200.0";
  if(change==="closed review")await h.owner.conversion("cancel");
  if(change==="session")h.session.current=false;
  const done=deferred();h.session.settled=()=>{if(h.session.states.at(-1)?.review?.fee==="200")done.resolve();};
  h.session.queued=undefined;gate.resolve();await sending;
  if(change==="fee"){
   assert.ifError(result?.error);await done.promise;
   assert.equal(h.session.states.at(-1)?.phase,"review");assert.equal(h.session.states.at(-1)?.review?.fee,"200");
  }else assert.ok(result?.error instanceof Error);
  assert.equal(h.f.calls.register,0);assert.equal(h.f.calls.finalize,0);
  assert.equal((await collectBatchRegistrations(h.stored)).length,0);
 }finally{gate.resolve();await sending;await h.close();}
});
