import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ArkAddress, collectContracts, CSVMultisigTapscript, identityDescriptor, InMemoryContractRepository,
  InMemoryBatchRegistrationRepository, InMemoryWalletRepository, MnemonicIdentity, RestOperatorProvider,
  RestIndexerProvider, SingleKey, Transaction, Wallet, type OperatorInfo, type VirtualCoin,
} from "@arkade-os/sdk";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {offchainFixture} from "../../test/offchain-fixture";
import {hex, paymentAmount} from "../protocol";
import {arkOnly, arkSnapshot} from "./ark";
import {newPhrase} from "./keys";
import {installOwnedContract} from "./trade";
import {paymentAddress} from "./destination";
import {requireFreshInputs} from "./payment";
import {psbtString,financialPSBT,parseSubmit} from "./psbt";

test("saved input observation checks exact eligibility without selecting its own reserved coins",async()=>{
  const sdk=await offchainFixture(),inputs=parseSubmit(sdk.request).inputs;
  const original=inputs.map(input=>({txid:input.txid,vout:input.vout,script:input.script,value:Number(input.value),
    createdAt:new Date(),status:{confirmed:true},isPreconfirmed:false,isSpent:false,isSwept:false,isUnrolled:false})) as VirtualCoin[];
  let coins=original,reads=0,paginated=false;
  const wallet={getSpendableVtxos:()=>{throw new Error("This operation's reservation is excluded from generic selection.");},
    indexerProvider:{getVtxos:async(query:unknown)=>{
      reads++;assert.deepEqual(query,{outpoints:inputs.map(({txid,vout})=>({txid,vout}))});
      return {vtxos:coins,...(paginated?{page:{current:0,total:1}}:{})};
    }}} as unknown as Wallet;
  await assert.rejects(requireFreshInputs(wallet,sdk.request,{coins:[],until:Date.now()-1}),/expired/);
  const selection={until:Date.now()+30_000,coins:original};
  await requireFreshInputs(wallet,sdk.request,selection);
  assert.equal(reads,0,"funding uses the exact SDK selection");
  await requireFreshInputs(wallet,sdk.request);
  for(const patch of [{isSpent:true},{isSwept:true},{script:"5120"+"00".repeat(32)},{value:1},{assets:[{assetId:"ab".repeat(32),amount:1n}]}]){
    coins=original.map(coin=>({...coin,...patch}));
    await assert.rejects(requireFreshInputs(wallet,sdk.request,{...selection,coins}),/not currently eligible/);
    await assert.rejects(requireFreshInputs(wallet,sdk.request),/not currently eligible/);
  }
  for(const invalid of [[],[...original,...original]]){
    coins=invalid;await assert.rejects(requireFreshInputs(wallet,sdk.request),/incomplete or duplicated/);
    await assert.rejects(requireFreshInputs(wallet,sdk.request,{...selection,coins}),/incomplete or duplicated/);
  }
  coins=original;paginated=true;
  await assert.rejects(requireFreshInputs(wallet,sdk.request),/incomplete or duplicated/);
  assert.equal(reads,9);
});
async function fixture() {
  const operator=SingleKey.fromRandomBytes(),operatorKey=hex(await operator.xOnlyPublicKey());
  const raw={...arkFixtureInfo(),signerPubkey:"02"+operatorKey,forfeitPubkey:"02"+operatorKey,
    checkpointTapscript:hex(CSVMultisigTapscript.encode({pubkeys:[await operator.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}).script)};
  const fetch=globalThis.fetch;
  let info:OperatorInfo;
  try {globalThis.fetch=async()=>Response.json(raw);info=await new RestOperatorProvider("https://fixture.invalid").getInfo();}
  finally {globalThis.fetch=fetch;}
  const coins:VirtualCoin[]=[];
  const pending=new Map<string,Transaction>();
  const calls={submit:0,finalize:0,graph:0,pendingHold:false};
  class Indexer extends RestIndexerProvider {
    override async getVtxos(filter:Parameters<RestIndexerProvider["getVtxos"]>[0]) {
      return {vtxos:coins.filter(coin=>filter?.scripts?.includes(coin.script) ||
        filter?.outpoints?.some(point=>point.txid===coin.txid && point.vout===coin.vout))};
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
  class Provider extends RestOperatorProvider {
    override async getInfo(){return info;}
    override async submitTx(tx:string,cps:string[]) {
      calls.submit++;
      calls.pendingHold=(await sender.getSpendableVtxos({requireSynced:true})).length===0;
      const ark=await operator.sign(financialPSBT(tx));
      pending.set(ark.id,ark);
      return {arkTxid:ark.id,finalArkTx:psbtString(ark),
        signedCheckpointTxs:await Promise.all(cps.map(async cp=>psbtString(await operator.sign(financialPSBT(cp)))))};
    }
    override async finalizeTx(id:string) {
      calls.finalize++;
      const tx=pending.get(id)!;
      for(const coin of coins) if(coin.txid===root.id) coin.isSpent=true;
      for(let vout=0;vout<tx.outputsLength;vout++) {
        const output=tx.getOutput(vout);
        if(output.amount && output.amount>=330n) coins.push({txid:id,vout,value:Number(output.amount),script:hex(output.script!),
          createdAt:new Date(),isUnrolled:false,isSpent:false,isPreconfirmed:true,status:{confirmed:false}});
      }
      pending.delete(id);
    }
  }
  let sender:Wallet;
  const provider=new Provider("https://fixture.invalid");
  const storage=()=>({walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryBatchRegistrationRepository()});
  const wallets:Wallet[]=[];
  try {
  sender=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:MnemonicIdentity.fromMnemonic(newPhrase(),{isMainnet:false}),walletMode:"hd",storage:storage(),settlementConfig:false,operatorProvider:provider,indexerProvider:indexer,onchainProvider:arkOnly});wallets.push(sender);
  const receiver=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:MnemonicIdentity.fromMnemonic(newPhrase(),{isMainnet:false}),walletMode:"hd",storage:storage(),settlementConfig:false,operatorProvider:provider,indexerProvider:indexer,onchainProvider:arkOnly});wallets.push(receiver);
  const recipientAddress=await receiver.getAddress();
  root=new Transaction({version:2});root.addInput({txid:"01".repeat(32),index:0});
  // Spend a separately allocated HD address, rather than only index zero.
  const [allocated]=await sender.getNewAddresses({forceNew:true});
  root.addOutput({script:ArkAddress.decode(allocated.address).pkScript,amount:42000n});
  const coin:VirtualCoin={txid:root.id,vout:0,value:42000,script:hex(root.getOutput(0).script!),
    createdAt:new Date(),isUnrolled:false,isSpent:false,isPreconfirmed:false,status:{confirmed:true}};
  coins.push(coin);await sender.getSpendableVtxos({requireSynced:true});
  return {sender,receiver,provider,calls,coins,indexer,address:recipientAddress,
    send:()=>sender.send({recipients:[{address:recipientAddress,amount:10000}],maxChangeFee:0}),
    async close(){await sender.dispose();await receiver.dispose();},
  };
  } catch(error) {
    for(const wallet of wallets) await wallet.dispose();
    throw error;
  }
}

test("ordinary SDK send delivers exact sats and returns the change to the sender",async()=>{
  const f=await fixture(),fetch=globalThis.fetch;let network=0;
  globalThis.fetch=async()=>{network++;throw new Error("routine payment must stay off-chain");};
  try {
    const id=await f.send();
    assert.deepEqual(f.coins.filter(c=>c.txid===id).map(c=>[c.vout,c.value]),[[0,10000],[1,32000]]);
    assert.equal(f.coins.find(c=>c.txid===id&&c.vout===0)?.script,hex(ArkAddress.decode(f.address).pkScript));
    const received=await f.receiver.getSpendableVtxos({requireSynced:true});
    assert.equal(received.reduce((sum,coin)=>sum+coin.value,0),10000);
    const change=await f.sender.getSpendableVtxos({requireSynced:true});
    assert.equal(change.reduce((sum,coin)=>sum+coin.value,0),32000);
    assert.equal(f.calls.submit,1);assert.equal(f.calls.finalize,1);
    assert.equal(f.calls.graph,0);assert.equal(network,0);
    assert.equal(f.calls.pendingHold,true);
  } finally {globalThis.fetch=fetch;await f.close();}
});

test("payment validation refuses other operators/networks, fractional or subdust values",async()=>{
  const f=await fixture();
  try {
    const operator=hex(f.sender.operatorPubkey),decoded=ArkAddress.decode(f.address);
    const wrongOperator=await SingleKey.fromRandomBytes().xOnlyPublicKey();
    assert.throws(()=>paymentAddress(new ArkAddress(wrongOperator,decoded.vtxoTaprootKey,"tark").encode(),operator,"tark"));
    assert.throws(()=>paymentAddress(new ArkAddress(decoded.serverPubKey,decoded.vtxoTaprootKey,"ark").encode(),operator,"tark"));
    for(const value of ["0","329","1.1","1e3","-1","9007199254740992"]) assert.throws(()=>paymentAmount(value));
    assert.equal(f.calls.submit,0);assert.equal(f.calls.finalize,0);
  } finally {await f.close();}
});

test("rechecking the SDK's own receive key needs no metadata write or script subscription",async t=>{
  const f=await fixture();
  try{
    const script=hex(ArkAddress.decode(f.address).pkScript);
    const [row]=await collectContracts(f.receiver.contractRepository,{script});
    assert.equal(row.metadata?.signingDescriptor,undefined);
    const saved={type:"default" as const,address:f.address,params:row.params,descriptor:await identityDescriptor(f.receiver.identity)};
    const update=t.mock.method(await f.receiver.getContractManager(),"updateContract");
    const subscribe=t.mock.method(f.indexer,"subscribeForScripts");
    await installOwnedContract(f.receiver,saved);
    await installOwnedContract(f.receiver,saved);
    await assert.rejects(installOwnedContract(f.receiver,{...saved,descriptor:await identityDescriptor(f.sender.identity)}));
    assert.equal(update.mock.callCount(),0);
    assert.equal(subscribe.mock.callCount(),0);
  }finally{await f.close();}
});

test("public SDK restores an unpaid HD output from its authenticated locator, rejects foreign bindings and advances allocation without scans",async()=>{
  const f=await fixture();let reopened:Wallet|undefined;
  const fetch=globalThis.fetch;let requests=0;
  try{
    const [allocated]=await f.sender.getNewAddresses({forceNew:true});
    const script=hex(ArkAddress.decode(allocated.address).pkScript);
    const [contract]=await collectContracts(f.sender.contractRepository, {script});
    const saved={type:"default" as const,address:allocated.address,descriptor:contract.metadata!.signingDescriptor as string,params:contract.params};
    globalThis.fetch=async()=>{requests++;throw new Error("HD locator recovery must not scan Bitcoin or Ark");};
    reopened=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:f.sender.identity,walletMode:"hd",settlementConfig:false,operatorProvider:f.provider,indexerProvider:f.indexer,onchainProvider:arkOnly,
      storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryBatchRegistrationRepository()}});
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
