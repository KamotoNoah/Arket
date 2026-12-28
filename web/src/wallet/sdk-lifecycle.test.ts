import {
  collectContracts,collectBatchRegistrations,Wallet,RestOperatorProvider,RestIndexerProvider,
  InMemoryWalletRepository,InMemoryContractRepository,InMemoryBatchRegistrationRepository,
  HDDescriptorProvider,DefaultContractHandler,DelegateContractHandler,DelegateVtxo,
  deriveDescriptorLeafPubKey,resolveDescriptorSigner,type OperatorInfo,SingleKey,
  verifyTapscriptSignatures,
} from "@arkade-os/sdk";
import {test} from "node:test";
import assert from "node:assert/strict";
import {newPhrase,deriveKeys} from "./keys";
import {offchainFixture} from "../../test/offchain-fixture";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {arkOnly} from "./ark";
import {installOwnedContract} from "./trade";
import {financialPSBT} from "./psbt";
import {schnorr,secp256k1} from "@noble/curves/secp256k1.js";
import {hex} from "../protocol";
import {InputExclusions} from "./input-exclusions";

test("SDK escrow and wallet identities sign messages without crypto.subtle",async t=>{
  const {bitcoin}=deriveKeys(newPhrase());
  const descriptors=await HDDescriptorProvider.create(bitcoin,new InMemoryWalletRepository());
  const signer=await resolveDescriptorSigner(descriptors.materializeDescriptorAt(3),bitcoin,descriptors);
  const random={getRandomValues:crypto.getRandomValues.bind(crypto)};
  t.mock.getter(globalThis,"crypto",()=>random);
  assert.equal(globalThis.crypto.subtle,undefined);
  const digest=crypto.getRandomValues(new Uint8Array(32));
  for(const identity of [SingleKey.fromRandomBytes(),bitcoin,signer]){
    assert.ok(schnorr.verify(await identity.signMessage(digest,"schnorr"),digest,await identity.xOnlyPublicKey()));
    assert.ok(secp256k1.verify(await identity.signMessage(digest,"ecdsa"),digest,await identity.compressedPublicKey(),{prehash:false}));
  }
});

for(const delegated of [false,true])for(const interrupted of ["submit","finalize"] as const)test(`SDK lost-${interrupted} lifecycle and fresh HD ${delegated?"delegated":"ordinary"} signing`,async t=>{
  const phrase=newPhrase(),keys=deriveKeys(phrase);
  const descriptors=await HDDescriptorProvider.create(keys.bitcoin,new InMemoryWalletRepository());
  const descriptor=descriptors.materializeDescriptorAt(3);let signer=await resolveDescriptorSigner(descriptor,keys.bitcoin,descriptors);
  const sdk=await offchainFixture(undefined,false,delegated,signer,true);
  const script=hex(sdk.script.pkScript),operator=hex(sdk.operatorKey);
  let lost=true;
  const provider=new class extends RestOperatorProvider{
    override async getInfo(){return {...arkFixtureInfo(),signerPubkey:"02"+operator} as unknown as OperatorInfo;}
    override async submitTx(tx:string,cps:string[]){const result=await sdk.transport.submitTx(tx,cps);if(lost&&interrupted==="submit"){lost=false;throw new Error("fixture lost submit");}return result;}
    override async finalizeTx(id:string,cps:string[]){await sdk.transport.finalizeTx(id,cps);if(lost){lost=false;throw new Error("fixture lost finalize");}}
    override getPendingTxs(intent:Parameters<typeof sdk.transport.getPendingTxs>[0]){return sdk.transport.getPendingTxs(intent);}
  }("https://fixture.invalid");
  const coin={txid:sdk.root.id,vout:0,script,tapTree:sdk.script.encode(),forfeitTapLeafScript:sdk.inputs[0].tapLeafScript,proofTapLeafScript:sdk.inputs[0].tapLeafScript,value:150000,createdAt:new Date(),status:{confirmed:true},isSpent:false,isUnrolled:false};
  const indexer=new class extends RestIndexerProvider{
    override async getVtxos(){return {vtxos:[coin]};}
    override async subscribeForScripts(){return "fixture";}
    override async unsubscribeForScripts(){}
    override async *getSubscription(){}
  }("https://fixture.invalid");
  const excluded:{txid:string;vout:number}[]=[];
  let storage={walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InputExclusions(()=>({operations:[],reservations:{inputs:excluded}})).share(new InMemoryBatchRegistrationRepository())};
  const open=(identity:typeof keys.bitcoin,stores=storage)=>Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity,walletMode:"hd",settlementConfig:false,operatorProvider:provider,indexerProvider:indexer,onchainProvider:{...arkOnly,getCoins:async()=>[]},storage:stores});
  let wallet=await open(keys.bitcoin);t.after(async()=>{await wallet.dispose();});
  const handler=delegated?DelegateContractHandler:DefaultContractHandler;
  const params=handler.serializeParams((delegated?(sdk.script as DelegateVtxo.Script).options:{pubKey:deriveDescriptorLeafPubKey(descriptor),serverPubKey:sdk.operatorKey,csvTimelock:{type:"seconds",value:86016n}}) as never);
  await (await wallet.getContractManager()).createContract({type:delegated?"delegate":"default",params,script,
    address:sdk.script.address(wallet.network.hrp,sdk.operatorKey).encode(),metadata:{signingDescriptor:descriptor}});
  excluded.push({txid:sdk.root.id,vout:0});
  assert.deepEqual(await wallet.getSpendableVtxos(),[]);
  await assert.rejects(wallet.send({address:await wallet.getAddress(),amount:10000}));
  assert.equal(sdk.calls.submit.length,0,"SDK selection must exclude retained financial inputs");
  excluded.length=0;
  await assert.rejects(wallet.send({address:await wallet.getAddress(),amount:10000}),/fixture lost (submit|finalize)/);
  assert.equal(sdk.calls.submit.length,1);
  signer=undefined!;sdk.identity=undefined!;keys.bitcoin=undefined!;
  const reopenedIdentity=deriveKeys(phrase); // distinct signer instance
  await wallet.dispose();wallet=await open(reopenedIdentity.bitcoin);
  const result=await wallet.finalizePendingTxs([coin as never]);
  assert.equal(result.finalized.length,interrupted==="submit"?1:0);
  assert.equal(sdk.calls.submit.length,1);assert.equal(sdk.calls.finalize.length,1);
  if(interrupted==="finalize"){
    // The native API has no accepted-finalization receipt: the operator's
    // pending set is empty after success, and the SDK clears its local flag.
    // Arket's narrow transport guard rejects this empty result instead.
    assert.deepEqual(result,{pending:[],finalized:[]});
    assert.equal((await wallet.walletRepository.getWalletState())?.settings?.hasPendingTx,false);
  }
  // Public API gap: a phrase with EMPTY SDK storage has no pending flag. Even
  // supplying exact public VTXOs does not ask the operator about pending work.
  await wallet.dispose();storage=undefined!;wallet=await open(deriveKeys(phrase).bitcoin,{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InputExclusions(()=>undefined).share(new InMemoryBatchRegistrationRepository())});
  // The retained marketplace adapter uses these public locators, rather than
  // an old signer instance or a second wallet, for exact checkpoint recovery.
  const address=sdk.script.address(wallet.network.hrp,sdk.operatorKey).encode();
  const type=delegated?"delegate":"default";
  const manager=await wallet.getContractManager();
  await manager.createContract({type,params,script,address,label:"retained payout",metadata:{kept:true}});
  const writes=t.mock.method(manager,"updateContract");
  const derive=t.mock.method(wallet,"signerForDescriptor");
  const saved={type,params,descriptor,address} as const;
  await installOwnedContract(wallet,saved);
  const initial=derive.mock.callCount();
  assert.ok(initial>0);
  await installOwnedContract(wallet,{...saved,params:{...params}});
  assert.equal(derive.mock.callCount(),initial,"the same verified binding needs no second HD derivation");
  assert.equal(writes.mock.callCount(),1);
  await assert.rejects(installOwnedContract(wallet,{...saved,descriptor:descriptors.materializeDescriptorAt(4)}),/not owned/);
  await manager.updateContract(script,{metadata:{kept:true}});
  await installOwnedContract(wallet,saved);
  const [payoutContract]=await collectContracts(wallet.contractRepository,{script});
  assert.equal(payoutContract.label,"retained payout");
  assert.deepEqual(payoutContract.metadata,{kept:true,signingDescriptor:descriptor});
  assert.equal(writes.mock.callCount(),3,"a cached binding must still repair lost signing metadata");
  const checked=derive.mock.callCount();
  await installOwnedContract(wallet,saved,true);
  assert.ok(derive.mock.callCount()>checked,"forced installation always verifies the descriptor again");
  const checkpoint=financialPSBT(sdk.calls.submit[0].checkpointTxs[0]);
  const signed=await (await wallet.signerForDescriptor(descriptor)).sign(checkpoint,[0]);
  verifyTapscriptSignatures(signed,0,[hex(deriveDescriptorLeafPubKey(descriptor))]);
  const pendingReads=sdk.calls.pending;
  assert.deepEqual(await wallet.finalizePendingTxs([coin as never]),{finalized:[],pending:[]});
  assert.equal(sdk.calls.pending,pendingReads);
  keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);
  reopenedIdentity.recovery.fill(0);reopenedIdentity.coordination.fill(0);reopenedIdentity.lifecycles.fill(0);
});

test("native SDK persistence failure aborts before batch registration",async t=>{
  const sdk=await offchainFixture(),operator=hex(sdk.operatorKey);
  let registrations=0,cancellations=0,persistenceFailures=0;
  t.mock.method(console,"error",()=>{});t.mock.method(console,"warn",()=>{});
  const intents=new InMemoryBatchRegistrationRepository();
  t.mock.method(intents,"saveBatchRegistration",async()=>{persistenceFailures++;throw new Error("fixture storage unavailable");});
  const provider=new class extends RestOperatorProvider{
    override async getInfo(){return {...arkFixtureInfo(),signerPubkey:"02"+operator} as unknown as OperatorInfo;}
    override async registerIntent():Promise<string>{registrations++;throw new Error("fixture stops registration");}
    override async deleteIntent():Promise<void>{cancellations++;throw new Error("fixture cancellation unavailable");}
    override async *getEventStream(){}
  }("https://fixture.invalid");
  const coin={txid:sdk.root.id,vout:0,script:hex(sdk.script.pkScript),value:150000,createdAt:new Date(),
    expiresAt:new Date(Date.now()+86400000),isSpent:false,isSwept:false,isUnrolled:false,isPreconfirmed:false,
    status:{confirmed:true}};
  const indexer=new class extends RestIndexerProvider{
    override async getVtxos(){return {vtxos:[coin]};}
    override async subscribeForScripts(){return "fixture";}
    override async unsubscribeForScripts(){}
    override async *getSubscription(){}
  }("https://fixture.invalid");
  const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:sdk.identity,walletMode:"static",settlementConfig:false,
    operatorProvider:provider,indexerProvider:indexer,onchainProvider:arkOnly,
    storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:intents}});
  t.after(()=>wallet.dispose());
  const params=DefaultContractHandler.serializeParams({pubKey:await sdk.identity.xOnlyPublicKey(),serverPubKey:sdk.operatorKey,csvTimelock:{type:"seconds",value:86016n}});
  await (await wallet.getContractManager()).createContract({type:"default",params,script:coin.script,address:sdk.script.address("tark",sdk.operatorKey).encode()});
  const inputs=await wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});
  await assert.rejects(wallet.settle({inputs,outputs:[{address:await wallet.getAddress(),amount:150000n}]}),/fixture storage unavailable/);
  assert.equal(registrations,0);
  assert.equal(cancellations,0);
  assert.ok(persistenceFailures>0);
  assert.deepEqual(await collectBatchRegistrations(intents),[]);
});
