import {toAtomicDecimal} from "@arkade-os/swap";
import assert from "node:assert/strict";
import type {TestContext} from "node:test";
import {Wallet,RestArkProvider,RestIndexerProvider,InMemoryWalletRepository,InMemoryContractRepository,InMemoryIntentRepository,
 MnemonicIdentity,SingleKey,HDDescriptorProvider,resolveDescriptorSigner,DefaultContractHandler,VHTLCV2ContractHandler,Transaction,identityDescriptor,
 type ArkadeInfo,type ExtendedContractVtxo,collectContracts} from "@arkade-os/sdk";
import {createSwapClient,InMemoryAssetSwapRepository,getSwapLockedOutpoints,type SwapClient,type CorridorSwapRecord,type SwapRecord} from "@arkade-os/swap";
import {lightningReceiveContract} from "@arkade-os/swap/protocol";
import {sha256} from "@noble/hashes/sha2.js";
import {offchainFixture} from "./offchain-fixture";
import {arkFixtureInfo} from "./ark-fixture";
import {fixtureSwap} from "./swap-record";
import {fixtureInvoice,lightningSolver} from "./lightning-fixture";
import {newPhrase} from "../src/wallet/keys";
import {hex} from "../src/protocol";
import {arkOnly,arkBalanceView} from "../src/wallet/ark";
import {sharedIntentRepository} from "../src/wallet/input-exclusions";
import {lightningInvoice} from "../src/wallet/invoice";

export async function swapClientFixture(t:TestContext,interruption?:string,hd=false){
 const sdk=await offchainFixture(),phrase=hd?newPhrase():undefined,root=phrase?MnemonicIdentity.fromMnemonic(phrase,{isMainnet:false}):SingleKey.fromRandomBytes();
 const privateKey=root instanceof SingleKey?root.toHex():undefined;
 const descriptors=phrase?await HDDescriptorProvider.create(root as MnemonicIdentity,new InMemoryWalletRepository()):undefined;
 const signingDescriptor=descriptors?.materializeDescriptorAt(7)??await identityDescriptor(root),payoutDescriptor=descriptors?.materializeDescriptorAt(8)??await identityDescriptor(root);
 const receiver=descriptors?await resolveDescriptorSigner(signingDescriptor,root,descriptors):root,payoutSigner=descriptors?await resolveDescriptorSigner(payoutDescriptor,root,descriptors):root;
 const preimage=crypto.getRandomValues(new Uint8Array(32)),paymentHash=hex(sha256(preimage));
 let now=Math.floor(Date.now()/1000),bitcoinTime=now,maturityReads=0,indexed=false,available=true,active=true,fail=interruption;
 t.mock.method(Date,"now",()=>now*1000);
 const payout=DefaultContractHandler.createScript(DefaultContractHandler.serializeParams({pubKey:await payoutSigner.xOnlyPublicKey(),serverPubKey:sdk.operatorKey,csvTimelock:{type:"seconds",value:2048n}}));
 const solver=await lightningSolver(hex(sdk.operatorKey),2048);
 const script=lightningReceiveContract({solverPubkey:Uint8Array.from(Buffer.from(solver.pubkey,"hex")),operatorPubkey:sdk.operatorKey,
  paymentHash,payoutPubkey:await receiver.xOnlyPublicKey(),payoutPkScript:payout.pkScript,solverRefundPkScript:sdk.script.pkScript,
  emulatorPubkey:sdk.operatorKey,claimDelay:512,refundLocktime:now+3600});
 const funding=new Transaction();funding.addInput({txid:"ab".repeat(32),index:0});funding.addOutput({script:script.pkScript,amount:1000n});
 const swap=fixtureSwap("lightning_receive","bc".repeat(32),"pending",{createdAt:now,updatedAt:now,expiresAt:now+3600,refundLocktime:now+3600,
  lockupPkScript:hex(script.pkScript),lockupAddress:script.address("tark",sdk.operatorKey).encode(),lockupParams:VHTLCV2ContractHandler.serializeParams(script.options),
  give:{asset:"bolt11:mutinynet/slip44:1",amount:toAtomicDecimal(1100n)},take:{asset:"arkade:mutinynet/slip44:1",amount:toAtomicDecimal(1000n)},
  artifact:{kind:"invoice",bolt11:fixtureInvoice(paymentHash,1100,now)},lock:{hash:paymentHash},
  profile:{payoutAddress:payout.address("tark",sdk.operatorKey).encode(),expectedAmount:1000,signer:{signingDescriptor},hashlock:{paymentHash,preimageHex:hex(preimage)}},
  ownedContracts:[{type:"default",params:DefaultContractHandler.serializeParams(payout.options),descriptor:payoutDescriptor,script:hex(payout.pkScript),address:payout.address("tark",sdk.operatorKey).encode()}],
 });
 let coins=[{txid:funding.id,vout:0,script:hex(script.pkScript),value:1000,isSpent:false,isSwept:false,isUnrolled:false,isPreconfirmed:false,
  tapTree:script.encode(),contractScript:hex(script.pkScript),status:{confirmed:false},createdAt:new Date()} as ExtendedContractVtxo];
 const observed=()=>{
  if(!indexed)return coins;
  const complete=sdk.calls.submit.filter(r=>sdk.finalized.has(Transaction.fromPSBT(Uint8Array.from(atob(r.signedArkTx),c=>c.charCodeAt(0))).id));
  const attempts=complete.map(r=>Transaction.fromPSBT(Uint8Array.from(atob(r.signedArkTx),c=>c.charCodeAt(0))));
  const checkpoints=complete.flatMap(r=>r.checkpointTxs.map(p=>Transaction.fromPSBT(Uint8Array.from(atob(p),c=>c.charCodeAt(0)))));
  return [...coins.map(c=>{const cp=checkpoints.find(p=>hex(p.getInput(0).txid!)===c.txid&&p.getInput(0).index===c.vout);return cp?{...c,isSpent:true,spentBy:cp.id}:c;}),
   ...attempts.flatMap(tx=>Array.from({length:tx.outputsLength},(_,vout)=>({txid:tx.id,vout,script:hex(tx.getOutput(vout).script!),value:Number(tx.getOutput(vout).amount),
    isSpent:false,isSwept:false,isUnrolled:false,isPreconfirmed:false,status:{confirmed:false},createdAt:new Date()})))];
 };
 let store=new InMemoryAssetSwapRepository();
 const bindFailure=()=>{const save=store.saveSwapRecord.bind(store);t.mock.method(store,"saveSwapRecord",async(record:SwapRecord)=>{
  const phase=record.family==="rfq"?record.attempts?.at(-1)?.transaction.phase:undefined;
  if(fail&&fail===phase){fail=undefined;throw new Error("fixture storage unavailable at "+phase);}await save(record);
 });};bindFailure();await store.saveSwapRecord(swap);
 const provider=new class extends RestArkProvider{
  override async getInfo(){return {...arkFixtureInfo(),signerPubkey:"02"+hex(sdk.operatorKey),forfeitPubkey:"02"+hex(sdk.operatorKey),checkpointTapscript:hex(sdk.serverUnrollScript.script)} as unknown as ArkadeInfo;}
  override async submitTx(tx:string,cps:string[]){if(!active)throw new Error("fixture stale session");const r=await sdk.transport.submitTx(tx,cps);if(fail==="lost submit"){fail=undefined;throw new Error("fixture lost submit reply");}return r;}
  override async finalizeTx(id:string,cps:string[]){if(!active)throw new Error("fixture stale session");await sdk.transport.finalizeTx(id,cps);if(fail==="lost finalize"){fail=undefined;throw new Error("fixture lost finalize reply");}}
  override async getPendingTxs(intent:Parameters<typeof sdk.transport.getPendingTxs>[0]){if(!available)throw new Error("fixture provider unavailable");return sdk.transport.getPendingTxs(intent);}
 }("https://fixture.invalid");
 const indexer=new class extends RestIndexerProvider{
  override async getVtxos(options?:Parameters<RestIndexerProvider["getVtxos"]>[0]){if(!available)throw new Error("fixture indexer unavailable");const all=observed();return {vtxos:options?.outpoints?all.filter(c=>options.outpoints!.some(p=>p.txid===c.txid&&p.vout===c.vout)):options?.scripts?all.filter(c=>options.scripts!.includes(c.script)):all};}
  override async getVirtualTxs(ids:string[]){return {txs:sdk.calls.finalize.flatMap(r=>r.finalCheckpointTxs).filter(raw=>ids.includes(Transaction.fromPSBT(Uint8Array.from(atob(raw),c=>c.charCodeAt(0))).id))};}
  override async subscribeForScripts(){return "fixture";}
  override async unsubscribeForScripts(){}
  override async *getSubscription(){}
 }("https://fixture.invalid");
 let wallet:Wallet,client:SwapClient;
 const open=async()=>{
  wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:phrase?MnemonicIdentity.fromMnemonic(phrase,{isMainnet:false}):SingleKey.fromHex(privateKey!),walletMode:hd?"hd":"static",settlementConfig:false,arkProvider:provider,indexerProvider:indexer,
   onchainProvider:{...arkOnly,async getChainTip(){maturityReads++;return {height:100,time:bitcoinTime,hash:"03".repeat(32)};}},
   storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:sharedIntentRepository(new InMemoryIntentRepository(),()=>[],()=>getSwapLockedOutpoints(store))}});
  const view=new Proxy(wallet,{get(target,name){if(name==="getBalance")return ()=>arkBalanceView(target).getBalance();const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;}});
  client=createSwapClient({wallet:view,repository:store,restoreFamilies:["rfq"],policy:{drive:"manual"},discovery:{network:"mutinynet",snapshot:[{
   solver:"fixture-ln",source:"fixture",sourceType:"local",pair:"BTC/lightning:BTC",base_asset:{id:"btc",name:"Bitcoin",ticker:"BTC",decimals:8},quote_asset:{id:"btc",name:"Bitcoin",ticker:"BTC",decimals:8},quote_corridor:"lightning",
   fee_bps:100,min_base_amount:"330",max_base_amount:"100000",min_quote_amount:toAtomicDecimal(1000n),max_quote_amount:"100000",discovery_pubkey:solver.pubkey,transports:{nostr:{relays:["wss://fixture.invalid"]}},
  }]},transportFor:()=>Object.assign(solver.transport,{attestedResponder:solver.pubkey}),corridors:{lightning:{decode:lightningInvoice}}});
  await client.ready;
 };
 await open();
 const poll=async()=>{await client.stop();await client.start();};
 t.after(async()=>{await client?.[Symbol.asyncDispose]();await wallet?.dispose();await store[Symbol.asyncDispose]();preimage.fill(0);solver.secretKey.fill(0);});
 return {sdk,swap,provider,indexer,solver,get store(){return store;},get wallet(){return wallet;},get client(){return client;},poll,
  async start(){await client.start();},
  async reopen(records?:SwapRecord[]|false){
   await client[Symbol.asyncDispose]();const identity=wallet.identity;await wallet.dispose();
   if(records!==false){const saved:SwapRecord[]=[];if(records)saved.push(...records);else {let after:string|undefined;do{const page=await store.getSwapRecordsPage({limit:100,after});saved.push(...page.items);after=page.nextCursor;}while(after);}
    await store[Symbol.asyncDispose]();store=new InMemoryAssetSwapRepository();for(const record of JSON.parse(JSON.stringify(saved)))await store.saveSwapRecord(record);bindFailure();}
   await open();assert.notEqual(wallet.identity,identity);await client.start();
  },
  async record(id=swap.id){return await store.getSwapRecord(id) as CorridorSwapRecord;},
  setIndexed(){indexed=true;},setAvailable(value:boolean){available=value;},setActive(value:boolean){active=value;},expire(){now+=3600;},setTime(value:number){now=value;},maturity(value:number){bitcoinTime=value;},
  get maturityReads(){return maturityReads;},interrupt(value:string){fail=value;},setCoins(value:typeof coins){coins=value;},get coins(){return coins;},
 };
}
