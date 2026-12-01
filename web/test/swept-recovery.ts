import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {Wallet,RestArkProvider,RestIndexerProvider,EsploraProvider,OnchainWallet,MnemonicIdentity,InMemoryWalletRepository,InMemoryContractRepository,InMemoryIntentRepository,VtxoManager,ArkAddress,
  SingleKey,Transaction,Intent,collectIntents,contractHandlers,verifyTapscriptSignatures,SettlementEventType,type ContractHandler,type Contract,type VtxoScript,type ExtendedCoin} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {newPhrase,escrowKey} from "../src/wallet/keys";
import {hex} from "../src/protocol";
import type {BatchRequest} from "../src/wallet/boarding";
import {disputeCryptoFixture} from "./trade-fixture";
import {binding,participant} from "../src/trade/model";
import {tradeInputs} from "../src/wallet/trade";
import {escrowContract} from "../src/wallet/contracts";
import {durableSdkIntents} from "../src/wallet/sdk-maintenance";
import {assertSdkOutpointsUnlocked} from "../src/wallet/input-exclusions";
import {recoveryBundle,decodeRecovery} from "../src/wallet/recovery";
import {sha256} from "@noble/hashes/sha2.js";

await import(new URL("../public/wasm_exec.js",import.meta.url).href);
const go=new (globalThis as any).Go();
void go.run((await WebAssembly.instantiate(await readFile(new URL("../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);

// The SDK cannot provide a complete signed graph before swept-only partial
// disclosure. Keep this negative guarantee counterexample beside the current
// SDK maintenance tests; do not preserve a second positive recovery implementation.
test("strict graph-before-disclosure policy blocks public SDK swept recovery",async()=>{
  const f=await boardingFixture({autonomousSweptRecovery:true});
  let wallet:Wallet|undefined,graphSeen=false,blocked=false;
  const send=async(request:BatchRequest)=>{
    const response=await fetch(f.bitcoinURL.replace(/\/api$/,"")+"/batch",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(request)});
    if(!response.ok)throw new Error("fixture batch unavailable");return response.json();
  };
  const overrides={
    registerIntent:async(intent:BatchRequest["intent"])=>(await send({kind:"boarding-register",renewal:true,intent})).intentId,
    deleteIntent:async()=>{throw new Error("fixture direct cleanup disabled");},
    confirmRegistration:async(intentId:string)=>{await send({kind:"boarding-confirm",intentId});},
    submitTreeNonces:async(batchId:string,pubkey:string,values:Map<string,{pubNonce:Uint8Array}>)=>{
      await send({kind:"boarding-nonces",batchId,pubkey,values:Object.fromEntries([...values].map(([id,value])=>[id,hex(value.pubNonce)]))});
    },
    submitTreeSignatures:async()=>{assert.equal(graphSeen,false);blocked=true;throw new Error("complete graph unavailable before disclosure");},
  };
  try{
    wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:MnemonicIdentity.fromMnemonic(newPhrase(),{isMainnet:false}),walletMode:"hd",settlementConfig:false,
      arkProvider:new Proxy(new RestArkProvider(f.bitcoinURL.replace(/\/api$/,"")),{get(target,name){
        if(name in overrides)return overrides[name as keyof typeof overrides];
        const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
      }}),indexerProvider:new RestIndexerProvider(f.bitcoinURL.replace(/\/api$/,"")),onchainProvider:new EsploraProvider(f.bitcoinURL),
      storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryIntentRepository()}});
    await f.fundVirtual(ArkAddress.decode(await wallet.getAddress()).pkScript,42000);
    f.coins[0].isSwept=true;f.coins[0].expiresAt=String(Math.floor(Date.now()/1000)-60);
    const original=wallet.createBatchHandler.bind(wallet);
    wallet.createBatchHandler=(...args)=>{const handler=original(...args);return {...handler,onBatchFinalization:async(...event)=>{
      graphSeen=true;return handler.onBatchFinalization(...event);
    }};};
    const manager=new VtxoManager(wallet,false);
    try{await assert.rejects(manager.renewVtxos());}finally{await manager.dispose();}
    assert.equal(blocked,true);assert.equal(f.calls.nonces,1);assert.equal(f.calls.signatures,0);assert.equal(f.calls.finalize,0);
  }finally{await wallet?.dispose();await f.close();}
});

// This handler only describes Arket's actual script through the SDK's public
// contract API. It never makes escrow inputs eligible for ordinary spending.
const escrowType="arket-swept-recovery-test";
const escrowHandler:ContractHandler&{deriveTapscripts:(script:VtxoScript,contract:Contract)=>Pick<ExtendedCoin,"tapTree"|"proofTapLeafScript"|"forfeitTapLeafScript">}={type:escrowType,
 createScript:params=>escrowContract(JSON.parse(params.binding)),
 serializeParams:params=>params as Record<string,string>,deserializeParams:params=>params,
 selectPath:(script,contract)=>({leaf:script.findLeaf(contract.params.leaf)}),
 getAllSpendingPaths:(script,contract)=>[{leaf:script.findLeaf(contract.params.leaf)}],
 getSpendablePaths:(script,contract)=>[{leaf:script.findLeaf(contract.params.leaf)}],
 isGenericallySpendable:()=>false,
 deriveTapscripts:(script,contract)=>({tapTree:script.encode(),proofTapLeafScript:script.findLeaf(contract.params.leaf),forfeitTapLeafScript:script.findLeaf(contract.params.leaf)}),
};
contractHandlers.register(escrowHandler);

for(const role of ["buyer","seller"] as const)
for(const failure of ["storage","lost registration reply"] as const)
test(`actual ${role}+arbiter escrow settlement preserves exact inputs after ${failure}`,async()=>{
 const escrow=await disputeCryptoFixture(role,role),f=await boardingFixture({operator:escrow.operator}),endpoint=f.bitcoinURL.replace(/\/api$/,"");
 const stored=new InMemoryIntentRepository(),repository=durableSdkIntents(stored),native=new RestArkProvider(endpoint);
 const raw=escrowKey(escrow[role],escrow.trade.id,escrow.data.generation),peer=SingleKey.fromPrivateKey(raw);
 let disclosures=0,confirmations=0,signatures=0;
 const providerID=crypto.randomUUID();
 const provider=new Proxy(native,{get(target,name){
  if(name==="registerIntent")return async(intent:Parameters<typeof native.registerIntent>[0])=>{
   const proof=Transaction.fromPSBT(Buffer.from(intent.proof,"base64")),[row]=await collectIntents(repository,{proofTxIds:[proof.id]});
   if(!row||row.registerProof!==intent.proof||row.registerProofMessage!==Intent.encodeMessage(intent.message))throw new Error("Exact intent was not saved; no submission");
   for(let i=0;i<proof.inputsLength;i++)verifyTapscriptSignatures(proof,i,[hex(await peer.xOnlyPublicKey()),escrow.data.arbiter],[],[1]);
   assert.equal(proof.outputsLength,1);assert.equal(proof.getOutput(0).amount,110000n);
   assert.equal(hex(proof.getOutput(0).script!),hex(ArkAddress.decode(participant(escrow.trade,role).address).pkScript));
   await repository.saveBatchRegistration({...row,state:"waiting_for_batch"});
   disclosures++;throw new Error("Accepted registration reply lost");
  };
  if(name==="deleteIntent")return async()=>{throw new Error("No durable cancellation evidence");};
  if(name==="confirmRegistration")return async()=>{confirmations++;};
  const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
 }});
 const identity=new Proxy(peer,{get(target,name){
  if(name==="sign")return async(...args:Parameters<typeof peer.sign>)=>{signatures++;return escrow.arbiter.sign(await target.sign(...args));};
  const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
 }});
 let wallet:Wallet|undefined,restored:Wallet|undefined;
 try{
  for(const lock of escrow.data.locks){
   lock.txid=await f.fundVirtual(Buffer.from(lock.script,"hex"),lock.value);lock.vout=0;
   const coin=f.coins.find(coin=>coin.outpoint.txid===lock.txid)!;coin.isSwept=true;
  }
  escrow.trade.details=JSON.stringify(escrow.data);
  const inputs=tradeInputs(escrow.trade).map(input=>({...input,createdAt:new Date(),expiresAt:new Date(Date.now()+86400000),
   isSwept:true,isSpent:false,isUnrolled:false,status:{confirmed:true},virtualStatus:{state:"settled" as const},
   proofTapLeafScript:input.tapLeafScript,forfeitTapLeafScript:input.tapLeafScript}));
  const options={walletMode:"static" as const,settlementConfig:false as const,arkProvider:provider,indexerProvider:new RestIndexerProvider(endpoint),onchainProvider:new EsploraProvider(f.bitcoinURL)};
  wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,...options,identity,storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:repository}});
  const manager=await wallet.getContractManager();
  for(const [i,input] of inputs.entries())await manager.createContract({type:escrowType,script:input.script,
   address:escrowContract(binding(escrow.trade,escrow.data.locks[i].role)).address("tark",wallet.arkServerPublicKey).encode(),
   params:{binding:JSON.stringify(binding(escrow.trade,escrow.data.locks[i].role)),leaf:hex(input.tapLeafScript[1].slice(0,-1))}});
  if(failure==="storage")stored.saveBatchRegistration=async()=>{throw new Error("Disk unavailable");};
  await assert.rejects(wallet.settle({inputs,outputs:[{address:participant(escrow.trade,role).address,amount:110000n}]}),
   failure==="storage"?/Exact intent was not saved/:/Accepted registration reply lost/);
  assert.equal(disclosures,failure==="storage"?0:1);assert.equal(confirmations,0);
  if(failure==="storage")return;
  const [row]=await collectIntents(repository);assert.equal(row.registrationId,undefined);assert.equal(row.batchId,undefined);assert.equal(row.state,"waiting_for_batch");
  // Restore authenticated retained material, rather than claiming a phrase
  // recreates a missing intent or a MuSig signing session.
  const bundle=recoveryBundle(escrow[role].recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:`probe:${row.proofTxId}`,revision:1,parent:null,payload:{intent:row}});
  const backup=decodeRecovery(escrow[role].recovery,bundle.event,bundle.parts),fresh=durableSdkIntents(new InMemoryIntentRepository());
  await fresh.saveBatchRegistration(backup.payload.intent as typeof row);
  await wallet.dispose();wallet=undefined;
  const priorSignatures=signatures;
  restored=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,...options,identity:SingleKey.fromPrivateKey(new Uint8Array(raw)),storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:fresh}});
  const [saved]=await collectIntents(fresh);assert.equal(saved.registerProof,row.registerProof);assert.equal(saved.deleteProof,row.deleteProof);
  assert.notEqual(hex(await restored.identity.signerSession().getPublicKey()),JSON.parse(saved.registerProofMessage).cosigners_public_keys[0],
   "A fresh signer cannot reconstruct the original SDK-created tree-signing session from this record");
  assert.deepEqual(await fresh.getLockedVtxoOutpoints(),inputs.map(({txid,vout})=>({txid,vout})));
  await assert.rejects(assertSdkOutpointsUnlocked(row.proofInputs,fresh),/reserved by a saved SDK settlement/);
  await assertSdkOutpointsUnlocked([{txid:"99".repeat(32),vout:0}],fresh);
  // A proof's transaction ID is not the lost server UUID. Public batch
  // joining cannot acknowledge the original registration using that ID.
  const handler=restored.createBatchHandler(saved.proofTxId,inputs,[]);
  assert.deepEqual(await handler.onBatchStarted({type:SettlementEventType.BatchStarted,id:crypto.randomUUID(),batchExpiry:604800n,
   intentIdHashes:[hex(sha256(new TextEncoder().encode(providerID)))]}),{skip:true});
  assert.equal(confirmations,0);assert.equal(disclosures,1);assert.equal(signatures,priorSignatures);
 }finally{await wallet?.dispose();await restored?.dispose();await f.close();escrow.close();raw.fill(0);}
});
