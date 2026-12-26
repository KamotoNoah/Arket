import {test} from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import {
  DefaultVtxo, InMemoryBatchRegistrationRepository, InMemoryContractRepository, InMemoryWalletRepository,
  IndexedDBBatchRegistrationRepository, collectBatchRegistrations, RestIndexerProvider, RestOperatorProvider,
  SingleKey, Transaction, Wallet, type BatchRegistration, type BoardingUtxoGroup, type Contract,
} from "@arkade-os/sdk";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {hex} from "../protocol";
import {arkOnly} from "./ark";
import {InputExclusions} from "./input-exclusions";
import {durableSdkIntents,maintenanceCommand,maintenanceReceipt,sdkMaintenance} from "./sdk-maintenance";
import type {WalletState} from "./types";

test("explicit maintenance admits reviews without authorizing a conflicting effect",async()=>{
 let connections=0,converted:string[]=[];
 const connect=async()=>{connections++;return {renew:async()=>"unused",conversion:async(action:string)=>{converted.push(action);}};};
 const read=()=>({marketRecoveryRequired:true});
 const publish=()=>assert.fail("no renewal view");
 await assert.rejects(maintenanceCommand({method:"renew"},connect,read,()=>false,publish),/saved reservations/);
 assert.equal(connections,0);
 await maintenanceCommand({method:"conversion",action:"review"},connect,read,()=>true,publish);
 await assert.rejects(maintenanceCommand({method:"conversion",action:"send",id:"review"},connect,read,()=>false,publish),/restoring reservations/);
 assert.deepEqual(converted,["review"]);
});

test("explicit renewal does not overwrite a newer pause or publish into a replaced session",async()=>{
 let release!:()=>void,reading=true;
 let stage:WalletState["renewal"];
 const held=new Promise<void>(resolve=>{release=resolve;});
 const connect=async()=>({conversion:async()=>{},renew:async()=>{await held;return {stage:"Nothing eligible"};}});
 const read=()=>{if(!reading)throw new Error("Wallet session changed.");return {renewal:stage};};
 const publish=()=>assert.fail("stale renewal publication");
 const first=maintenanceCommand({method:"renew"},connect,read,()=>false,publish);
 await Promise.resolve();
 const paused={phase:"paused",stage:"Known outcome is unavailable"} as const;
 stage=paused;
 release();await first;
 assert.equal(stage,paused);
 const second=maintenanceCommand({method:"renew"},connect,read,()=>false,publish);
 await Promise.resolve();reading=false;
 await assert.rejects(second,/Wallet session changed/);
});

test("manual renewal explains SDK fee and output limits before settlement",async t=>{
 const {VtxoManager}=await import("@arkade-os/sdk");
 t.mock.method(VtxoManager.prototype,"getRecoverableBalance",async()=>({recoverable:0n}));
 let reason="";
 t.mock.method(VtxoManager.prototype,"renewVtxos",async()=>{throw new Error(reason);});
 const owner=sdkMaintenance({settle(){assert.fail("unexpected settlement");},onchainProvider:{}} as never,{} as never,{} as never,
   {current:()=>true,allowed:()=>true,receiving:()=>false,changed:()=>{},refresh:async()=>{},exclusive:action=>action(),chainTip:async()=>{throw new Error("unexpected chain read");}});
 try{
  reason="No VTXOs available to renew: every expiring VTXO is worth less than its own intent fee";
  assert.deepEqual(await owner.renew(),{stage:"Renewal would use all eligible funds in fees. Nothing was submitted."});
  reason="No VTXOs available to renew within the per-output limit 800";
  assert.deepEqual(await owner.renew(),{stage:"Each eligible coin exceeds the provider’s renewal limit of 800 sats per output. Nothing was submitted."});
 }finally{await owner.close();}
});

test("conversion reviews observe every deposit but select only live, unreserved SDK boarding inputs",async t=>{
 const raw={...arkFixtureInfo(),boardingExitDelay:"10"};
 t.mock.method(globalThis,"fetch",async()=>Response.json(raw));
 const operator=new RestOperatorProvider("https://operator.invalid");
 const identity=SingleKey.fromRandomBytes(),pubKey=await identity.xOnlyPublicKey();
 const reserved={txid:"02".repeat(32),vout:0};
 const repository=new InputExclusions(()=>({operations:new Map(),reservations:{inputs:[reserved]}}))
   .share(durableSdkIntents(new InMemoryBatchRegistrationRepository()));
 const wallet=await Wallet.create({identity,walletMode:"static",settlementConfig:false,manualOnchainSync:true,
   operatorProvider:operator,indexerProvider:new RestIndexerProvider("https://indexer.invalid"),onchainProvider:arkOnly,
   storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:repository}});
 t.after(()=>wallet.dispose());
 const signer=hex(wallet.operatorPubkey);
 function group(byte:string,delay=10n,height=100):BoardingUtxoGroup{
   const csvTimelock={type:"blocks" as const,value:delay};
   const tapscript=new DefaultVtxo.Script({pubKey,serverPubKey:wallet.operatorPubkey,csvTimelock});
   return {serverPubKey:signer,csvTimelock,tapscript,coins:[{txid:byte.repeat(32),vout:0,value:1000,
     tapTree:tapscript.encode(),proofTapLeafScript:tapscript.forfeit(),forfeitTapLeafScript:tapscript.forfeit(),
     status:{confirmed:height>0,block_height:height}}]};
 }
 const active=group("01"),locked=group("02"),short=group("03",5n),expired=group("04",10n,50),pending=group("05",10n,0);
 const delegated={...group("06"),delegated:true as const};
 let groups=[active,locked,short,expired,pending,delegated],reads=0,receiving=true,pauseDuringRead=false;
 wallet.getBoardingUtxosForSigners=async signers=>{
   assert.deepEqual([...signers],[signer]);
   reads++;
   if(pauseDuringRead)receiving=false;
   return groups;
 };
 let view:WalletState["conversion"],observed:WalletState["receiving"];
 const owner=sdkMaintenance(wallet,operator,repository,{
   current:()=>true,allowed:()=>true,receiving:()=>receiving,changed:()=>{},refresh:async()=>{},exclusive:action=>action(),
   chainTip:async()=>({height:101,time:1700000000,hash:"ab".repeat(32)}),conversionChanged:value=>{view=value;},boardingChanged:value=>{observed=value;},
 });
 t.after(()=>owner.close());
 await owner.conversion("review");
 assert.equal(reads,1);
 assert.equal(observed?.pendingSats,"6000");
 assert.equal(observed?.deposits?.length,6);
 assert.deepEqual(view?.review?.inputs,[{outpoint:`${active.coins[0].txid}:0`,value:"1000"}]);
 await owner.conversion("cancel");
 groups=[short];
 await assert.rejects(owner.conversion("review"),/no confirmed, unreserved/);
 assert.equal(observed?.stage,"Bitcoin deposit needs recovery");
 groups=[active];pauseDuringRead=true;
 const beforePause=observed;
 await assert.rejects(owner.conversion("review"),/conversion is paused/);
 await assert.rejects(owner.conversion("review"),/conversion is paused/);
 assert.equal(reads,3);
 assert.equal(observed,beforePause);
});

test("a shared script distinguishes a saved Bitcoin conversion from an Ark renewal after reload",async t=>{
 const tree=new DefaultVtxo.Script({pubKey:await SingleKey.fromRandomBytes().xOnlyPublicKey(),
   serverPubKey:await SingleKey.fromRandomBytes().xOnlyPublicKey(),csvTimelock:{type:"blocks",value:10n}});
 const script=hex(tree.pkScript);
 const contract:Contract={type:"default",scope:"both",script,params:{},address:"shared",state:"active",createdAt:1};
 const contracts=new Map([[script,contract]]);
 const proof=new Transaction(),txid="ab".repeat(32);
 proof.addInput({txid:"00".repeat(32),index:0});
 proof.addInput({txid,index:0,witnessUtxo:{amount:2000n,script:tree.pkScript}});
 proof.addOutput({amount:1900n,script:tree.pkScript});
 const original:BatchRegistration={proofTxId:proof.id,registerProof:Buffer.from(proof.toPSBT()).toString("base64"),
   registerProofMessage:JSON.stringify({type:"register",onchain_output_indexes:[]}),state:"waiting_for_batch",
   createdAt:1,updatedAt:1,deleteProof:"signed-delete",deleteProofMessage:"delete",partialForfeits:[],proofInputs:[{txid,vout:0}]};
 assert.equal(maintenanceReceipt(proof,contracts,original)?.boarding,false);
 const name=crypto.randomUUID(),store=new IndexedDBBatchRegistrationRepository(name);
 t.after(()=>store[Symbol.asyncDispose]());
 const repository=durableSdkIntents(store);
 const classified={...original,coalescedBoarding:true};
 await repository.saveBatchRegistration(classified);
 await repository.saveBatchRegistration({...original,state:"batch_in_progress",batchId:"new-round"});
 const reopened=new IndexedDBBatchRegistrationRepository(name);
 t.after(()=>reopened[Symbol.asyncDispose]());
 const [saved]=await collectBatchRegistrations(reopened);
 assert.equal(maintenanceReceipt(proof,contracts,saved)?.boarding,true);
 assert.equal(maintenanceReceipt(proof,contracts,{...saved,proofTxId:"cd".repeat(32)})?.boarding,false);
});
