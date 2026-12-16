import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex,unhex,type Trade } from "../protocol";
import {CHAIN} from "../deployment";
import { Transaction } from "@arkade-os/sdk";
import { serviceUnit } from "../../test/service-unit";
import { needsPendingDetail,tradeCommands,type SavedCommand } from "./trade-runtime";
import { read,writeCommand } from "../trade/storage";
import {receivingAddress,tradeCommandSlot} from "../trade/model";
import { EscrowReservations,exitReservationView } from "./escrow-reservations";
import {sharedIntentRepository} from "./input-exclusions";
import { FinancialJournal } from "./financial";
import {sellerPairingFixture} from "../../test/seller-pairing-fixture";
import { deriveKeys, newPhrase, escrowKey, tradeIdentity, signTrade } from "./keys";
import { decodeRecovery, recoveryBundle } from "./recovery";
import { coordinatorRecovery, coordinatorRecoveryBytes, openCoordinatorRecovery, verifyCoordinatorReceipt, restoreCoordinatorHistory, type StoredCoordinatorRecovery } from "./coordinator-recovery";

test("fresh phrase recovery authenticates the original coordinator's exact encrypted trade record", () => {
  const phrase = newPhrase(), first = deriveKeys(phrase), secret = schnorr.utils.randomSecretKey();
  const authority = hex(schnorr.getPublicKey(secret));
  const binding = { trade_id: crypto.randomUUID(), generation: crypto.randomUUID(), operation_id: crypto.randomUUID(),
    phase: "match", request_digest: "12".repeat(32) };
  const payload = { kind: "trade", protocol: "arket.market.v1", publicLocator: "fixture-public-locator", consent: "exact saved consent" };
  const bundle = recoveryBundle(first.recovery, { domain: "arket.recovery.v2", network: "mutinynet", entity: `command:${binding.operation_id}`,
    revision: 1, parent: null, payload });
  const recovery = coordinatorRecovery(first, authority, binding, bundle);
  const signature = hex(schnorr.sign(sha256(coordinatorRecoveryBytes(recovery)), secret));
  first.recovery.fill(0); first.lifecycles.fill(0); first.coordination.fill(0);
  // There is no original signer, IndexedDB, relay or in-memory record cache.
  const restored = deriveKeys(phrase);
  try {
    assert.deepEqual(openCoordinatorRecovery(restored, authority, { recovery, signature }).record.payload, payload);
    assert.ok(!recovery.payload.includes("fixture-public-locator"));
    assert.throws(() => verifyCoordinatorReceipt(recovery, null), /receipt/);
    for (const field of ["authority", "account", "actor", "recipient", "generation", "operation_id", "phase", "request_digest", "digest"] as const) {
      assert.throws(() => openCoordinatorRecovery(restored, authority, { recovery: { ...recovery, [field]: "13".repeat(32) }, signature }), /invalid/);
    }
    assert.throws(() => openCoordinatorRecovery(restored, authority, { recovery: { ...recovery, payload: recovery.payload + " " }, signature }), /invalid/);
    assert.throws(() => openCoordinatorRecovery(restored, "14".repeat(32), { recovery, signature }), /invalid/);
  } finally { restored.recovery.fill(0); restored.lifecycles.fill(0); restored.coordination.fill(0); secret.fill(0); }
});

test("fresh standing restore retains the exact closure and its private blind",async()=>{
  const phrase=newPhrase(),keys=deriveKeys(phrase),secret=schnorr.utils.randomSecretKey(),authority=hex(schnorr.getPublicKey(secret));
  const trade_id=crypto.randomUUID(),generation=crypto.randomUUID(),operation_id=crypto.randomUUID();
  const actor=tradeIdentity(keys,trade_id).actor;
  const payload={count:1,blinded:"ab",standing:{window:{sender:"61".repeat(32),box:"fixture-ciphertext"}}};
  const command:TradeCommand={network:"mutinynet",coordinator:"arket-local-v1",action:"standing",command_id:operation_id,trade_id,actor,expected_revision:"2",payload:JSON.stringify(payload)};
  const signed={command,signature:signTrade(tradeCommandBytes(command),keys,trade_id)};
  const standingState={window:{secret:Array.from(crypto.getRandomValues(new Uint8Array(32))),count:1,opened:true,
    closing:{trade:trade_id,payload,blind:{count:1,blinded:"ab",inv:"cd",serial:"ef"}}}};
  const archive=(state:unknown)=>{
    const bundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:`command:${operation_id}`,revision:1,parent:null,
      payload:{protocol:"arket.market.v1",kind:"trade-command",signed,standingState:state}});
    const recovery=coordinatorRecovery(keys,authority,{trade_id,generation,operation_id,phase:"standing",request_digest:hex(sha256(tradeCommandBytes(command)))},bundle);
    return {recovery,signature:hex(schnorr.sign(sha256(coordinatorRecoveryBytes(recovery)),secret))};
  };
  const record=archive(standingState),restored=deriveKeys(phrase);
  const load=(stored:StoredCoordinatorRecovery,restore:NonNullable<Parameters<typeof restoreCoordinatorHistory>[7]>)=>
    restoreCoordinatorHistory(restored,authority,async after=>historyPage([stored],after),()=>{},async()=>assert.fail("unexpected member"),async()=>assert.fail("unexpected financial dispatch"),undefined,restore);
  await assert.rejects(load(archive({...standingState,window:{...standingState.window,closing:{...standingState.window.closing,trade:crypto.randomUUID()}}}),async()=>assert.fail("invalid claim was restored")));
  let checkpoints=0;
  await load(record,async value=>{checkpoints++;assert.deepEqual(value,standingState);});
  assert.equal(checkpoints,1);
  const claim=await read<SavedCommand>("commands",tradeCommandSlot(command));
  assert.ok(claim);
  assert.equal(needsPendingDetail(claim),false);
  assert.ok(!record.recovery.payload.includes(payload.blinded+payload.standing.window.box));
});

test("coordinator recovery is bounded to essential phase material", () => {
  const keys = deriveKeys(newPhrase());
  try {
    const event = { content: "x".repeat(256 * 1024) } as Parameters<typeof coordinatorRecovery>[3]["event"];
    assert.throws(() => coordinatorRecovery(keys, "12".repeat(32), { trade_id: crypto.randomUUID(), generation: crypto.randomUUID(),
      operation_id: crypto.randomUUID(), phase: "submit", request_digest: "13".repeat(32) }, { event }), /essential-record limit/);
  } finally { keys.recovery.fill(0); keys.lifecycles.fill(0); keys.coordination.fill(0); }
});

// The same decoder/importer used by the worker, with real SDK-owned public
// descriptors, signed/encrypted commands and coordinator storage receipts.
async function historyWallet(keys:ReturnType<typeof deriveKeys>,operator:Uint8Array,delegateProvider?:import("@arkade-os/sdk").DelegateProvider){
  const provider=new class extends RestArkProvider{
    override async getInfo(){return {...arkFixtureInfo(),signerPubkey:"02"+hex(operator)} as unknown as ArkadeInfo;}
  }("https://fixture.invalid");
  const indexer=new class extends RestIndexerProvider{
    override async getVtxos(){return {vtxos:[]};}
    override async subscribeForScripts(){return "fixture";}
    override async unsubscribeForScripts(){}
    override async *getSubscription(){}
  }("https://fixture.invalid");
  return Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:keys.bitcoin,walletMode:"hd",settlementConfig:false,delegateProvider,arkProvider:provider,indexerProvider:indexer,onchainProvider:arkOnly,
    storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryIntentRepository()}});
}
async function historyFixture(phrase:string,large=false){
  const keys=deriveKeys(phrase),secret=schnorr.utils.randomSecretKey(),authority=hex(schnorr.getPublicKey(secret));
  const operator=schnorr.getPublicKey(schnorr.utils.randomSecretKey()),wallet=await historyWallet(keys,operator);
  const records:StoredCoordinatorRecovery[]=[];
  let payloadBytes=0;
  try{
    const member=await newTradeMember(wallet,keys,crypto.randomUUID(),crypto.randomUUID(),authority);
    const child=escrowKey(keys,member.id,member.generation);
    let person;
    try{person={actor:member.actor,key:hex(await SingleKey.fromPrivateKey(child).xOnlyPublicKey()),chat:tradeIdentity(keys,member.id).chatPublicKey,address:member.address};}
    finally{child.fill(0);}
    do{
      // Opaque, client-encrypted command context is allowed by the archive
      // protocol. High entropy prevents compression hiding the transport size.
      const statement=large?hex(crypto.getRandomValues(new Uint8Array(32768))):"fixture public context";
      const command:TradeCommand={network:"mutinynet",coordinator:"arket-local-v1",action:"draft",command_id:crypto.randomUUID(),
        trade_id:member.id,actor:member.actor,expected_revision:"0",payload:JSON.stringify({principal:"100000",fiat:"10000",makerRole:"buyer",generation:member.generation,person,statement})};
      const signed={command,signature:signTrade(tradeCommandBytes(command),keys,member.id)};
      const bundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:`command:${command.command_id}`,revision:1,parent:null,
        payload:{protocol:"arket.market.v1",kind:"trade-command",member,signed}});
      const recovery=coordinatorRecovery(keys,authority,{trade_id:member.id,generation:member.generation,operation_id:command.command_id,
        phase:command.action,request_digest:hex(sha256(tradeCommandBytes(command)))},bundle);
      records.push({recovery,signature:hex(schnorr.sign(sha256(coordinatorRecoveryBytes(recovery)),secret))});
      payloadBytes+=new TextEncoder().encode(recovery.payload).length;
    }while(large&&payloadBytes<=17*1024*1024);
    if(large){
      const signer=await (await import("@arkade-os/sdk")).contractSigner(wallet,member.descriptor);
      const sdk=await offchainFixture(undefined,false,false,signer,true),id=sdk.built.arkTx.id;
      const submit={protocol:"arket.market.v1",stage:"submit",request:sdk.request,payment:{destination:member.address,owned:[0]}};
      const response=await sdk.transport.submitTx(sdk.request.signedArkTx,sdk.request.checkpointTxs);
      const final={protocol:"arket.market.v1",stage:"finalize",request:{arkTxid:id,finalCheckpointTxs:await Promise.all(response.signedCheckpointTxs.map(async cp=>encodePSBT(await sdk.identity.sign(decodePSBT(cp)))))},response};
      const pack=(payload:typeof submit|typeof final)=>{
        const bundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:`financial:${id}:${payload.stage}`,revision:1,parent:null,payload});
        const recovery=coordinatorRecovery(keys,authority,{trade_id:member.id,generation:member.generation,operation_id:id,phase:payload.stage,request_digest:recoveryDigest(payload.request)},bundle);
        payloadBytes+=new TextEncoder().encode(recovery.payload).length;
        return {recovery,signature:hex(schnorr.sign(sha256(coordinatorRecoveryBytes(recovery)),secret))};
      };
      // Split exact phases across the entire large history. No orphan phase
      // may become an admitted operation while later pages are unavailable.
      records.unshift(pack(final));records.push(pack(submit));
    }
    return {authority,operator,records,payloadBytes};
  }finally{await wallet.dispose();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);secret.fill(0);}
}
const cursor=(n:number)=>n?n.toString(16).padStart(64,"0"):"";
function coverage(records:StoredCoordinatorRecovery[]){
 const r=records[0].recovery;return {account:r.account,network:"mutinynet" as const,coordinator:"arket-local-v1",authority:r.authority,head:cursor(records.length)};
}
function historyPage(records:StoredCoordinatorRecovery[],after:string){
  const offset=after?Number.parseInt(after,16):0,next=Math.min(offset+32,records.length);
  return {...coverage(records),records:records.slice(offset,next),cursor:cursor(next),complete:next===records.length,...(next<records.length?{next:cursor(next)}:{})};
}

test("coordinator restore exceeds 16 MiB, resumes a failed page and never needs the original SDK storage/signer",{timeout:120000},async()=>{
  const phrase=newPhrase(),f=await historyFixture(phrase,true),keys=deriveKeys(phrase),wallet=await historyWallet(keys,f.operator);
  const starts:string[]=[];
  let failed=false,maxPageBytes=0,installed=0,admitted=0;
  const install=async(member:TradeMember)=>{await installTradeMember(wallet,keys,member);installed++;};
  try{
    assert.ok(f.payloadBytes>16*1024*1024);
    await assert.rejects(restoreCoordinatorHistory(keys,f.authority,async after=>{
      starts.push(after);
      if(starts.length===3){failed=true;throw new TypeError("fixture temporary coordinator failure");}
      const page=historyPage(f.records,after);maxPageBytes=Math.max(maxPageBytes,JSON.stringify(page).length);return page;
    },()=>{},install,async()=>{admitted++;}),RecoveryFailure);
    assert.equal(failed,true);assert.equal(admitted,0);
    const paused=await recoveryImportProgress(keys.accountID,f.authority);
    assert.equal(decodeRecovery(keys.recovery,paused!.event,paused!.parts).payload.cursor,cursor(64));
    assert.equal((await localRecovery(keys.accountID,"financial:")).length,0);
    // Only the persisted cursor survives into a new attempt. Earlier pages
    // must not be downloaded/decrypted again after a transport interruption.
    const resumed:string[]=[];
    await restoreCoordinatorHistory(keys,f.authority,async after=>{
      resumed.push(after);const page=historyPage(f.records,after);maxPageBytes=Math.max(maxPageBytes,JSON.stringify(page).length);return page;
    },()=>{},install,async()=>{admitted++;});
    assert.equal(resumed[0],cursor(64));assert.equal(admitted,1);assert.ok(installed>0);
    assert.equal((await localFinancialReservations(keys.accountID,keys.recovery)).length,1);
    assert.ok(maxPageBytes<9*1024*1024);
    console.info(JSON.stringify({fixture:"incremental authenticated coordinator restore",payloadBytes:f.payloadBytes,records:f.records.length,
      resumedAfterRecords:64,maxPageBytes,wholeHistoryPayloadRetainedByImporter:false,financialEffects:0,liveNetwork:false}));
  }finally{await wallet.dispose();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("a stale restore callback cannot install records or advance its checkpoint",async()=>{
  const phrase=newPhrase(),f=await historyFixture(phrase),keys=deriveKeys(phrase);
  let current=true,installed=0;
  try{
    await assert.rejects(restoreCoordinatorHistory(keys,f.authority,async after=>{current=false;return historyPage(f.records,after);},
      ()=>{if(!current)throw new Error("Wallet session changed.");},async()=>{installed++;},async()=>{}),/session changed/);
    assert.equal(installed,0);assert.equal(await recoveryImportProgress(keys.accountID,f.authority),undefined);
  }finally{keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("only authenticated complete account coverage admits an empty archive, with retry after incomplete coverage",async()=>{
  const phrase=newPhrase(),f=await historyFixture(phrase),keys=deriveKeys(phrase),wallet=await historyWallet(keys,f.operator);
  try{
    await assert.rejects(restoreCoordinatorHistory(keys,f.authority,async()=>({records:[],cursor:"",...coverage(f.records),head:"",complete:false}),()=>{},async()=>{},async()=>{}),RecoveryFailure);
    await restoreCoordinatorHistory(keys,f.authority,async after=>historyPage(f.records,after),()=>{},
      member=>installTradeMember(wallet,keys,member),async()=>{});
  }finally{await wallet.dispose();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

import {Wallet,RestArkProvider,RestIndexerProvider,InMemoryWalletRepository,InMemoryContractRepository,InMemoryIntentRepository,SingleKey,type ArkadeInfo} from "@arkade-os/sdk";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {arkOnly} from "./ark";
import {newTradeMember,installTradeMember} from "./trade";
import {tradeCommandBytes,type TradeCommand,type TradeMember} from "../trade/model";
import {recoveryImportProgress,localRecovery,saveRecovery} from "./recovery-store";
import {RecoveryFailure} from "./types";

test("financial import stages split pages without exposing orphan phases, then resumes exact reservations",async()=>{
 const phrase=newPhrase(),keys=deriveKeys(phrase),secret=schnorr.utils.randomSecretKey(),authority=hex(schnorr.getPublicKey(secret));
 const sdk=await offchainFixture(undefined,false,false,undefined,true),id=sdk.built.arkTx.id;
 const submit={protocol:"arket.market.v1",stage:"submit",request:sdk.request,payment:{destination:"fixture same-wallet recovery",owned:[0]}};
 const response=await sdk.transport.submitTx(sdk.request.signedArkTx,sdk.request.checkpointTxs);
 const final={protocol:"arket.market.v1",stage:"finalize",request:{arkTxid:id,finalCheckpointTxs:await Promise.all(response.signedCheckpointTxs.map(async cp=>encodePSBT(await sdk.identity.sign(decodePSBT(cp)))))},response};
 const trade=crypto.randomUUID(),generation=crypto.randomUUID();
 const pack=(payload:typeof submit|typeof final)=>{
  const bundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:`financial:${id}:${payload.stage}`,revision:1,parent:null,payload});
  const recovery=coordinatorRecovery(keys,authority,{trade_id:trade,generation,operation_id:id,phase:payload.stage,request_digest:recoveryDigest(payload.request)},bundle);
  return {recovery,signature:hex(schnorr.sign(sha256(coordinatorRecoveryBytes(recovery)),secret))};
 };
 const records=[pack(final),pack(submit)];
 let failed=false,admitted=0;
 try{
  await assert.rejects(restoreCoordinatorHistory(keys,authority,async after=>{
   if(after===cursor(1)){failed=true;throw Error("fixture interrupted before submit page");}
   return {...coverage(records),complete:false,records:[records[0]],cursor:cursor(1),next:cursor(1)};
  },()=>{},async()=>{},async()=>{admitted++;}),RecoveryFailure);
  assert.equal(failed,true);assert.equal(admitted,0);
  assert.equal((await localRecovery(keys.accountID,"financial:")).length,0);
  await restoreCoordinatorHistory(keys,authority,async after=>historyPage(records,after),()=>{},async()=>{},async operation=>{
   admitted++;assert.equal(operation.status,"uncertain");
   assert.deepEqual(operation.stages.get("submit"),submit);assert.deepEqual(operation.stages.get("finalize"),final);
  });
  assert.equal(admitted,1);assert.equal((await localFinancialReservations(keys.accountID,keys.recovery)).length,1);
  // A later catch-up outage cannot erase already admitted exact exclusions.
  await assert.rejects(restoreCoordinatorHistory(keys,authority,async()=>{throw Error("fixture catch-up outage");},()=>{},async()=>{},async()=>{assert.fail("duplicate admission");}),RecoveryFailure);
  assert.equal((await localFinancialReservations(keys.accountID,keys.recovery)).length,1);
  // A crash after admission keeps only the account cursor; exact records are
  // not re-admitted or replaced on the final empty-page check.
  await restoreCoordinatorHistory(keys,authority,async after=>historyPage(records,after),()=>{},async()=>{},async()=>{assert.fail("re-admitted completed import");});
  const corrupt=pack({...submit,request:{...submit.request,checkpointTxs:[]}});
  await assert.rejects(restoreCoordinatorHistory(keys,authority,async after=>historyPage([...records,corrupt],after),()=>{},async()=>{},async()=>{}),/conflicting exact/);
  assert.equal((await localFinancialReservations(keys.accountID,keys.recovery)).length,1);
 }finally{keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);secret.fill(0);}
});
import {offchainFixture,encodePSBT,decodePSBT} from "../../test/offchain-fixture";
import {localFinancialReservations} from "./financial";
import {recoveryDigest} from "./recovery-store";


for(const delegated of [false,true])test("a rotated trade payout restores the original HD signer, delegated="+delegated,async t=>{
 const {ArkAddress,collectContracts,contractSigner}=await import("@arkade-os/sdk");
 const old=CHAIN.retiredSigners.at(-1)!.slice(2),active=CHAIN.signer.slice(2);
 const phrase=newPhrase(),keys=deriveKeys(phrase),restoredKeys=deriveKeys(phrase);
 const delegate=hex(await SingleKey.fromRandomBytes().xOnlyPublicKey());
 const wallet=await historyWallet(keys,unhex(old),delegated?{
   async getDelegateInfo(){return {pubkey:"02"+delegate,fee:"0",delegateAddress:receivingAddress(delegate,old)};},
   async delegate(){throw new Error("restoring a payout cannot delegate funds");}
 }:undefined);
 const restored=await historyWallet(restoredKeys,unhex(active));
 t.after(async()=>{
  await wallet.dispose();await restored.dispose();
  for(const k of [keys,restoredKeys]){k.recovery.fill(0);k.coordination.fill(0);k.lifecycles.fill(0);}
 });
 const member=await newTradeMember(wallet,keys,crypto.randomUUID(),crypto.randomUUID(),hex(schnorr.getPublicKey(schnorr.utils.randomSecretKey())));
 const {pubKey,delegatePubKey}=member.params;
 assert.equal(delegatePubKey,delegated?delegate:undefined);
 assert.equal(member.address,receivingAddress(pubKey,old,delegatePubKey));
 const migrated=receivingAddress(pubKey,active,delegatePubKey);
 await installTradeMember(restored,restoredKeys,member);
 const [contract]=await collectContracts(restored.contractRepository,{script:hex(ArkAddress.decode(migrated).pkScript)});
 assert.equal(contract.address,migrated);
 assert.equal(contract.type,member.type);
 assert.equal(contract.metadata?.signingDescriptor,member.descriptor);
 assert.equal(hex(await(await contractSigner(restored,member.descriptor)).xOnlyPublicKey()),pubKey);
 assert.equal(member.params.serverPubKey,old);
 await assert.rejects(installTradeMember(restored,restoredKeys,{...member,address:migrated}));
 await assert.rejects(installTradeMember(restored,restoredKeys,{...member,params:{...member.params,csvTimelock:"42"}}));
 await assert.rejects(installTradeMember(restored,restoredKeys,{...member,params:{...member.params,serverPubKey:delegate}}));
});

test("SDK delegated trade payouts allocate fresh descriptors and restore their exact contract without a delegate service",async()=>{
 const phrase=newPhrase(),keys=deriveKeys(phrase),operator=schnorr.getPublicKey(schnorr.utils.randomSecretKey()),delegate=SingleKey.fromRandomBytes();
 const {DefaultVtxo,collectContracts,contractSigner}=await import("@arkade-os/sdk");
 const pubkey=await delegate.xOnlyPublicKey(),address=new DefaultVtxo.Script({pubKey:pubkey,serverPubKey:operator,csvTimelock:{type:"seconds",value:2048n}}).address("tark",operator).encode();
 let effects=0;
 const wallet=await historyWallet(keys,operator,{async getDelegateInfo(){return {pubkey:"02"+hex(pubkey),fee:"0",delegateAddress:address};},async delegate(){effects++;}});
 const restoredKeys=deriveKeys(phrase),restored=await historyWallet(restoredKeys,operator);
 try{
  const member=await newTradeMember(wallet,keys,crypto.randomUUID(),crypto.randomUUID(),hex(operator));
  assert.equal(member.type,"delegate");
  const next=await newTradeMember(wallet,keys,crypto.randomUUID(),crypto.randomUUID(),hex(operator));
  assert.notEqual(next.address,member.address);assert.notEqual(next.descriptor,member.descriptor);
  await installTradeMember(restored,restoredKeys,JSON.parse(JSON.stringify(member)));
  const [contract]=await collectContracts(restored.contractRepository,{script:hex((await import("@arkade-os/sdk")).ArkAddress.decode(member.address).pkScript)});
  assert.equal(contract.type,"delegate");assert.equal(contract.metadata?.signingDescriptor,member.descriptor);
  assert.deepEqual(await(await contractSigner(wallet,member.descriptor)).xOnlyPublicKey(),await(await contractSigner(restored,member.descriptor)).xOnlyPublicKey());
  const restoredSigner=await contractSigner(restored,member.descriptor),message=sha256(new TextEncoder().encode("fixture recovery ownership"));
  assert.ok(schnorr.verify(await restoredSigner.signMessage(message,"schnorr"),message,await restoredSigner.xOnlyPublicKey()));
  assert.equal(effects,0,"allocating or restoring a member cannot authorize delegation or spend");
 }finally{await wallet.dispose();await restored.dispose();for(const k of [keys,restoredKeys]){k.recovery.fill(0);k.coordination.fill(0);k.lifecycles.fill(0);}}
});

test("empty admission rejects foreign or missing coverage and does not discard local reservations",async()=>{
 const keys=deriveKeys(newPhrase()),authority="12".repeat(32),page={account:keys.coordinationPublicKey,network:"mutinynet" as const,coordinator:"arket-local-v1",authority,head:"",complete:true,records:[],cursor:""};
 for(const invalid of [{account:"13".repeat(32)},{authority:"14".repeat(32)},{network:"mainnet"},{coordinator:"arket-other"},{complete:undefined},{head:cursor(1)}]){
  await assert.rejects(restoreCoordinatorHistory(keys,authority,async()=>({...page,...invalid}) as typeof page,()=>{},async()=>assert.fail(),async()=>assert.fail()),RecoveryFailure);
 }
 assert.deepEqual(await restoreCoordinatorHistory(keys,authority,async()=>page,()=>{},async()=>assert.fail(),async()=>assert.fail()),{empty:true});
});

test("last-page member installation failure does not advance the cursor or admit staged reservations before retry",async()=>{
 const phrase=newPhrase(),keys=deriveKeys(phrase),secret=schnorr.utils.randomSecretKey(),authority=hex(schnorr.getPublicKey(secret));
 const operator=schnorr.getPublicKey(schnorr.utils.randomSecretKey()),wallet=await historyWallet(keys,operator),restored=await historyWallet(keys,operator);
 try{
  const member=await newTradeMember(wallet,keys,crypto.randomUUID(),crypto.randomUUID(),authority);
  const signer=await (await import("@arkade-os/sdk")).contractSigner(wallet,member.descriptor);
  const sdk=await offchainFixture(undefined,false,false,signer,true),id=sdk.built.arkTx.id;
  const submit={protocol:"arket.market.v1",stage:"submit",request:sdk.request,payment:{destination:member.address,owned:[0],trade:{member}}};
  const response=await sdk.transport.submitTx(sdk.request.signedArkTx,sdk.request.checkpointTxs);
  const final={protocol:"arket.market.v1",stage:"finalize",request:{arkTxid:id,finalCheckpointTxs:await Promise.all(response.signedCheckpointTxs.map(async cp=>encodePSBT(await sdk.identity.sign(decodePSBT(cp)))))},response};
  const submitBundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:`financial:${id}:submit`,revision:1,parent:null,payload:submit});
  const finalBundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:`financial:${id}:finalize`,revision:1,parent:null,payload:final});
  const headBundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:`command:${id}`,revision:1,parent:null,
   payload:{protocol:"arket.market.v1",member,phases:[submitBundle,finalBundle]}});
  const recovery=coordinatorRecovery(keys,authority,{trade_id:member.id,generation:member.generation,operation_id:id,phase:"publish",request_digest:recoveryDigest(submit.request)},headBundle);
  const records:StoredCoordinatorRecovery[]=[{recovery,signature:hex(schnorr.sign(sha256(coordinatorRecoveryBytes(recovery)),secret))}];
  let attempts=0,admitted=0;
  // 1. Interruption on the first install attempt (during ingest of the last page).
  await assert.rejects(restoreCoordinatorHistory(keys,authority,async after=>historyPage(records,after),()=>{},async()=>{
   attempts++;throw new Error("fixture interrupted during ingest member install");
  },async()=>{admitted++;}),/interrupted during ingest/);
  assert.equal(attempts,1);assert.equal(admitted,0);
  assert.equal(await recoveryImportProgress(keys.accountID,authority),undefined);
  // 2. Retry succeeds during ingest, then fails during admit's member install before staged admission commits.
  await assert.rejects(restoreCoordinatorHistory(keys,authority,async after=>historyPage(records,after),()=>{},async m=>{
   attempts++;
   if(attempts===3)throw new Error("fixture interrupted during admit member install");
   await installTradeMember(restored,keys,m);
  },async()=>{admitted++;}),/interrupted during admit/);
  assert.equal(attempts,3);assert.equal(admitted,0);
  // 3. Final retry re-runs the failed admit member install and completes admission.
  await restoreCoordinatorHistory(keys,authority,async after=>historyPage(records,after),()=>{},async m=>{
   attempts++;await installTradeMember(restored,keys,m);
  },async()=>{admitted++;});
  assert.equal(attempts,4);assert.equal(admitted,1);
  assert.equal((await localFinancialReservations(keys.accountID,keys.recovery)).length,1);
 }finally{await wallet.dispose();await restored.dispose();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);secret.fill(0);}
});

function sponsoredRefresh(sponsor:{txid:string;vout:number}){
  const proof=new Transaction({version:2});
  for(let index=0;index<3;index++)proof.addInput({txid:"46".repeat(32),index});
  proof.addInput({txid:sponsor.txid,index:sponsor.vout});
  for(let index=0;index<3;index++)proof.addOutput({script:new Uint8Array([0x51]),amount:1000n});
  return {refresh:{feeSats:12,proof:encodePSBT(proof)}};
}

function archivedReservation(keys:ReturnType<typeof deriveKeys>,secret:Uint8Array,action:"renew_escrow"|"pair_bond",args:unknown){
  const authority=hex(schnorr.getPublicKey(secret));
  const trade_id=crypto.randomUUID(),generation=crypto.randomUUID(),operation_id=crypto.randomUUID();
  const actor=tradeIdentity(keys,trade_id).actor,scope=action==="renew_escrow"?"renewal-sponsor":"seller-funding";
  const entity=`${scope}:${trade_id}:${operation_id}`;
  const command:TradeCommand={network:"mutinynet",coordinator:"arket-local-v1",action,
    command_id:operation_id,trade_id,actor,expected_revision:"5",payload:JSON.stringify(args)};
  const signed={command,signature:signTrade(tradeCommandBytes(command),keys,trade_id)};
  const member={protocol:"arket.market.v1",coordinator:{network:"mutinynet",authority},id:trade_id,generation,actor};
  const payload={protocol:"arket.market.v1",kind:"trade-command",member,signed};
  const bundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload});
  const recovery=coordinatorRecovery(keys,authority,{trade_id,generation,operation_id,phase:action,
    request_digest:hex(sha256(tradeCommandBytes(command)))},bundle);
  const record={recovery,signature:hex(schnorr.sign(sha256(coordinatorRecoveryBytes(recovery)),secret))};
  return {trade_id,generation,actor,command,signed,record,entity};
}

for(const action of ["renew_escrow","pair_bond"] as const)for(const advanced of [false,true])test(`phrase restore keeps ${action} wallet inputs reserved until a confirmed ${advanced?"late":"initial"} refusal`,async()=>{
  const phrase=newPhrase(),keys=deriveKeys(phrase),restored=deriveKeys(phrase);
  const secret=schnorr.utils.randomSecretKey(),authority=hex(schnorr.getPublicKey(secret));
  let args,points;
  if(action==="renew_escrow"){
    const sponsor={txid:"73".repeat(32),vout:7};
    args=sponsoredRefresh(sponsor);
    points=[sponsor];
  }else{
    const {plan,coins,payout,pairingConsent,close}=await sellerPairingFixture();
    args={locks:plan.locks,securePrincipal:plan.trade.principal_sats,payout,pairingConsent};
    points=coins.map(({txid,vout})=>({txid,vout}));
    close();
  }
  const {trade_id,generation,actor,command,signed,record}=archivedReservation(keys,secret,action,args);
  const journal=new FinancialJournal(restored.accountID,restored.recovery,undefined);
  try{
    let interrupt=true;
    const replay=()=>restoreCoordinatorHistory(restored,authority,async after=>historyPage([record],after),()=>{},
      async saved=>{
        assert.equal(saved.actor,actor);
        if(interrupt)throw new Error("interrupted before archive cursor commit");
      },async()=>assert.fail("unexpected financial dispatch"),journal.reservations);
    await assert.rejects(replay(),/interrupted before archive cursor commit/);
    assert.deepEqual(journal.reservations.inputs,points);
    assert.deepEqual((await EscrowReservations.open(restored.accountID,restored.recovery)).inputs,points);
    const saved=await read<SavedCommand>("commands",tradeCommandSlot(command));
    assert.ok(saved);
    assert.equal(needsPendingDetail(saved),false);
    assert.equal(needsPendingDetail({...saved,transport:{} as NonNullable<SavedCommand["transport"]>}),true);
    const calls:string[]=[];
    let refused=false;
    const channel=serviceUnit(async operation=>{
      calls.push(operation);
      if(operation==="receipt"&&refused)return Response.json({code:action==="pair_bond"?"pairing_inputs":"renewal_fee_changed"},{status:409});
      if(operation==="receipt")return Response.json({code:"receipt_pending"},{status:404});
      assert.equal(operation,"command");
      return Response.json({code:"revision_changed",message:"Trade changed."},{status:409});
    });
    channel.grant=async()=>{};
    const owner=tradeCommands(restored,"01".repeat(32),undefined,async()=>channel,undefined,undefined,journal);
    if(advanced){
      const closed={id:trade_id,maker_role:"seller",maker:actor,revision:"8",state:"refunded",details:JSON.stringify({generation})} as Trade;
      const approved={...saved,status:"done" as const};
      await owner.reconcileReservation(approved,{...closed,revision:command.expected_revision});
      await owner.reconcileReservation(approved,{...closed,details:JSON.stringify({generation,renewal:signed,pairingConsent:signed})});
      assert.deepEqual(calls,[]);
      await owner.reconcileReservation(approved,closed);
      assert.deepEqual((await EscrowReservations.open(restored.accountID,restored.recovery)).inputs,points);
      refused=true;
      await owner.reconcileReservation(approved,closed);
      assert.deepEqual(calls,["receipt","receipt"]);
    }else{
      await assert.rejects(owner.sendReceipt(saved),/Trade changed/);
      assert.deepEqual(calls,["receipt","command"]);
    }
    assert.deepEqual((await EscrowReservations.open(restored.accountID,restored.recovery)).inputs,[]);
    interrupt=false;
    await replay();
    assert.deepEqual(journal.reservations.inputs,[]);
  }finally{
    for(const value of [keys,restored]){value.recovery.fill(0);value.lifecycles.fill(0);value.coordination.fill(0);}
    secret.fill(0);
  }
});

test("a seller retries the same pairing after an unavailable reservation and releases inputs only on conflict",async t=>{
  const f=await sellerPairingFixture(),secret=schnorr.utils.randomSecretKey();
  t.after(()=>{f.close();secret.fill(0);});
  const keys=f.seller,authority=hex(schnorr.getPublicKey(secret));
  const {record,command}=archivedReservation(keys,secret,"pair_bond",{
    locks:f.plan.locks,securePrincipal:f.trade.principal_sats,payout:f.payout,pairingConsent:f.pairingConsent});
  const points=f.coins.map(({txid,vout})=>({txid,vout}));
  const journal=new FinancialJournal(keys.accountID,keys.recovery,undefined);
  await restoreCoordinatorHistory(keys,authority,async after=>historyPage([record],after),()=>{},async()=>{},
    async()=>assert.fail("unexpected financial dispatch"),journal.reservations);
  const saved=await read<SavedCommand>("commands",tradeCommandSlot(command));
  assert.ok(saved);
  const calls:string[]=[];
  let unavailable=true;
  const channel=serviceUnit(async(operation,{body})=>{
    calls.push(operation);
    assert.deepEqual(JSON.parse(String(body)),saved.signed);
    if(operation==="receipt")return Response.json({code:"receipt_pending"},{status:404});
    assert.equal(operation,"command");
    return unavailable?Response.json({code:"unavailable"},{status:503}):Response.json({code:"financial_inputs_reserved"},{status:409});
  });
  const owner=tradeCommands(keys,"01".repeat(32),undefined,async()=>channel,undefined,undefined,journal);
  await assert.rejects(owner.sendReceipt(saved),{status:503,code:"unavailable"});
  const retry=await read<SavedCommand>("commands",saved.id);
  assert.ok(retry?.status==="pending"&&retry.transport&&!retry.inputsRefused);
  assert.deepEqual(journal.reservations.inputs,points);
  assert.deepEqual((await EscrowReservations.open(keys.accountID,keys.recovery)).inputs,points);
  unavailable=false;
  await assert.rejects(owner.sendReceipt(retry),{status:409,code:"financial_inputs_reserved"});
  assert.deepEqual(calls,["receipt","command","receipt","command"]);
  assert.ok((await read<SavedCommand>("commands",saved.id))?.inputsRefused);
  assert.deepEqual(journal.reservations.inputs,[]);
  assert.deepEqual((await EscrowReservations.open(keys.accountID,keys.recovery)).inputs,[]);
});

test("a refused pairing frees only its exclusive input across restart, exit checks and archive replay",async t=>{
  const f=await sellerPairingFixture();
  t.after(()=>f.close());
  const keys=f.seller,secret=schnorr.utils.randomSecretKey(),authority=hex(schnorr.getPublicKey(secret));
  t.after(()=>{secret.fill(0);});
  const [a,b]=f.coins.map(({txid,vout})=>({txid,vout}));
  const pairing=archivedReservation(keys,secret,"pair_bond",{locks:f.plan.locks,securePrincipal:f.trade.principal_sats,payout:f.payout,pairingConsent:f.pairingConsent});
  const renewal=archivedReservation(keys,secret,"renew_escrow",sponsoredRefresh(a));
  const records=[pairing.record,renewal.record];
  const archive=new Map(records.map(stored=>{
    const head=openCoordinatorRecovery(keys,authority,stored);
    return [head.record.entity,head];
  }));
  let journal=new FinancialJournal(keys.accountID,keys.recovery,undefined);
  const selection=sharedIntentRepository(new InMemoryIntentRepository(),()=>journal.operations.values(),async()=>[...journal.reservations.inputs]);
  const locked=()=>selection.getLockedVtxoOutpoints();
  const owner=()=>tradeCommands(keys,"01".repeat(32),undefined,undefined,undefined,undefined,journal);
  const replay=(interrupt=false)=>restoreCoordinatorHistory(keys,authority,async after=>historyPage(records,after),()=>{},
    async()=>{if(interrupt)throw new Error("interrupted");},async()=>assert.fail("unexpected financial dispatch"),journal.reservations);
  await assert.rejects(replay(true),/interrupted/);
  const pair=await read<SavedCommand>("commands",tradeCommandSlot(pairing.command));
  const renew=await read<SavedCommand>("commands",tradeCommandSlot(renewal.command));
  assert.ok(pair&&renew);
  assert.deepEqual(await locked(),[a,b]);
  const refusal={status:409,code:"revision_changed"};
  await owner().retainRefusal(pair,{...refusal,status:503});
  await owner().retainRefusal(pair,{...refusal,code:"receipt_pending"});
  await assert.rejects(owner().retainRefusal({...pair,signed:{...pair.signed,signature:"00".repeat(64)}},refusal));
  await assert.rejects(journal.reservations.refuse(pair,refusal,()=>{throw new Error("wallet locked");}),/wallet locked/);
  assert.deepEqual(await locked(),[a,b]);
  assert.equal((await exitReservationView(archive)).size,2);

  await owner().retainRefusal(pair,refusal);
  assert.deepEqual(await locked(),[a]);
  await assert.rejects(writeCommand(pair,()=>{}),/refused/);
  const rejected=await read<SavedCommand>("commands",pair.id);
  assert.ok(rejected?.inputsRefused);
  await assert.rejects(owner().sendReceipt(rejected),/inputs were refused/);
  journal=new FinancialJournal(keys.accountID,keys.recovery,undefined,[],undefined,undefined,
    await EscrowReservations.open(keys.accountID,keys.recovery));
  assert.deepEqual(await locked(),[a]);
  await replay();
  assert.deepEqual(await locked(),[a]);
  assert.deepEqual([...(await exitReservationView(archive)).keys()],[renewal.entity]);
  await owner().retainRefusal(renew,{status:409,code:"renewal_fee_changed"});
  assert.deepEqual(await locked(),[]);
  assert.deepEqual((await EscrowReservations.open(keys.accountID,keys.recovery)).inputs,[]);
  assert.equal((await exitReservationView(archive)).size,0);
  assert.equal(archive.size,2);
});

test("a missing reservation slot recovers the original signed command and encrypted bytes once",async t=>{
  const keys=deriveKeys(newPhrase()),secret=schnorr.utils.randomSecretKey(),authority=hex(schnorr.getPublicKey(secret));
  t.after(()=>{keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);secret.fill(0);});
  const point={txid:"73".repeat(32),vout:2};
  const {record,entity,command,signed}=archivedReservation(keys,secret,"renew_escrow",sponsoredRefresh(point));
  const head=openCoordinatorRecovery(keys,authority,record);
  const member=head.record.payload.member as TradeMember;
  const slot=tradeCommandSlot(command);
  const saved={entity,event:head.event,parts:head.parts,digest:recoveryDigest(head.record.payload),pending:1 as const,background:1 as const};
  const fresh=new EscrowReservations(keys.accountID,keys.recovery);
  await assert.rejects(fresh.save(saved,{...signed,recovery:record.recovery,command:{...command,expected_revision:"7"}},()=>{}),RecoveryFailure);
  assert.deepEqual(fresh.inputs,[]);
  assert.deepEqual(await localRecovery(keys.accountID),[]);
  // A tab closed after saving its ciphertext and before inserting a pending command.
  await saveRecovery(keys.accountID,saved);
  const reservations=await EscrowReservations.open(keys.accountID,keys.recovery);
  assert.deepEqual(reservations.inputs,[point]);
  assert.equal(await read("commands",slot),undefined);
  const restore=(owner:TradeMember)=>reservations.recover("renew_escrow",owner,()=>{},(c,bundle)=>
    coordinatorRecovery(keys,authority,{trade_id:c.trade_id,generation:owner.generation,operation_id:c.command_id,
      phase:c.action,request_digest:hex(sha256(tradeCommandBytes(c)))},bundle));
  assert.deepEqual(await restore({...member,generation:crypto.randomUUID()}),[]);
  assert.deepEqual(await restore(member),[slot]);
  assert.deepEqual(await restore(member),[]);
  assert.deepEqual(await read("commands",slot),{id:slot,signed:{...signed,recovery:record.recovery},status:"pending"});
  assert.deepEqual((await reservations.withArchive([head])).inputs,[point]);
  await assert.rejects(reservations.withArchive([{...head,record:{...head.record,revision:2}}]),RecoveryFailure);
  assert.deepEqual(reservations.inputs,[point]);
});
