import {labOfferPolicy} from "../dev/offer-policy";
import "fake-indexeddb/auto";
import {IDBFactory} from "fake-indexeddb";
import assert from "node:assert/strict";
import {after,test,type TestContext} from "node:test";
import {setImmediate} from "node:timers/promises";
import {IndexedDBBatchRegistrationRepository,IndexedDBWalletRepository,Wallet} from "@arkade-os/sdk";
import {emptyArkBalance} from "../../test/ark-fixture";
import {relayFixture} from "../../test/relay-fixture";
import {COORDINATOR,NETWORK,type Trade} from "../protocol";
import {configureWalletNetwork,walletNetwork} from "./ark";
import {deriveKeys,newPhrase} from "./keys";
import {ReceivingSession} from "./lightning";
import {RecoveryReplicas,validateReplicas} from "./recovery";
import {RecoveryOutbox} from "./recovery-outbox";
import {queueRecovery,recoveryRecord,watchRecoveryRecords} from "./recovery-store";
import {loadWalletSettings} from "./storage";
import {WriterSession} from "./writer";
import {RecoveryFailure,type WalletCommand,type WalletReply} from "./types";

// Send commands through the worker's real message handler, including the
// independent discovery path that can join a queued connect during startup.
type Reply={id:string;result?:WalletReply;state?:WalletReply["state"];error?:string};
const requests=new Map<string,(reply:Reply)=>void>();
const location=new URL("http://localhost");
const previous=Object.getOwnPropertyDescriptor(globalThis,"self");
Object.assign(globalThis,{self:{location,postMessage(reply:Reply & {display?:WalletReply}){
  // Like the wallet client, keep the request open through progress updates.
  if(reply.display)return;
  requests.get(reply.id)?.(reply);
  requests.delete(reply.id);
}}});
after(()=>{if(previous)Object.defineProperty(globalThis,"self",previous);else Reflect.deleteProperty(globalThis,"self");});
await configureWalletNetwork(async()=>({...labOfferPolicy,network:NETWORK,coordinator:COORDINATOR,fixture:true,signer:walletNetwork.signer,
  arkURL:location.origin+"/ark",bitcoinURL:location.origin+"/bitcoin",boardingEnabled:false,lightningEnabled:false}));
await import("./worker");

function send(command:WalletCommand){
  const id=crypto.randomUUID();
  return new Promise<Reply>(resolve=>{
    requests.set(id,resolve);
    self.onmessage!(new MessageEvent("message",{data:{id,command}}));
  });
}
async function stateAfter(command:WalletCommand){
  const {error,result}=await send(command);
  assert.equal(error,undefined);
  assert.ok(result?.state);
  return result.state;
}
const lock=()=>self.onmessage!(new MessageEvent("message",{data:{command:{method:"lock"}}}));
const password="worker-fixture-password";
function gate(){
  let open!:()=>void;
  const promise=new Promise<void>(resolve=>{open=resolve;});
  return {open,promise};
}

async function opening(t:TestContext,hold:"ordinary"|"maintenance"|"subscription"){
  const entered=gate(),release=gate();
  const calls={opens:0,ordinary:0,maintenance:0,discoveries:0,subscriptions:0,disposed:[] as number[]};
  const original=globalThis.indexedDB;
  globalThis.indexedDB=new IDBFactory();
  const network=t.mock.method(globalThis,"fetch",async()=>{throw new Error("Unexpected network request");});
  t.after(async()=>{
    release.open();
    lock();
    await setImmediate(); // Lock starts asynchronous SDK disposal.
    globalThis.indexedDB=original;
    assert.equal(calls.subscriptions,0);
    assert.equal(calls.disposed.length,calls.opens);
    assert.equal(network.mock.callCount(),0);
  });
  let fail=false,subscriptionAttempts=0;
  async function read(kind:"ordinary"|"maintenance"){
    if(++calls[kind]!==1||kind!==hold)return;
    entered.open();
    await release.promise;
    if(fail)throw new Error("Could not read pending "+kind);
  }
  t.mock.method(IndexedDBBatchRegistrationRepository.prototype,"getBatchRegistrationsPage",async()=>{
    await read("maintenance");
    return {items:[]};
  });
  t.mock.method(Wallet,"create",async()=>{
    const id=++calls.opens;
    return {
      walletRepository:{getWalletState:async()=>{await read("ordinary");}},
      isTransactionBusy:()=>false,onchainProvider:{},settle:()=>assert.fail("Unexpected settlement"),
      getContractManager:async()=>({
        onContractEvent(){
          if(++subscriptionAttempts===1&&hold==="subscription")throw new Error("Could not read contract events");
          calls.subscriptions++;
          return ()=>{calls.subscriptions--;};
        },
        getContractsWithVtxos:async()=>[],getStoredContractsWithVtxos:async()=>[],
      }),
      getAddress:async()=>"wallet-"+id,getSpendableVtxos:async()=>[],getBalance:async()=>emptyArkBalance(),
      restore:async()=>{calls.discoveries++;},dispose:async()=>{calls.disposed.push(id);},
    };
  });
  const phrase=newPhrase();
  const restored=await stateAfter({method:"restore",phrase,password});
  assert.equal(restored.status,"unlocked");
  return {calls,phrase,entered:entered.promise,release:release.open,reject:()=>{fail=true;release.open();}};
}

const handoffDispute={method:"bitcoinDispute",action:"handoff",trade:{id:"disputed",details:"{}"} as Trade} as const;
const relays=["ws://localhost:8101","ws://localhost:8102"];
async function exitOpening(t:TestContext){
  const {bitcoinDisputesAcceptance,recoveryRelays}=walletNetwork;
  Object.assign(walletNetwork,{bitcoinDisputesAcceptance:true,recoveryRelays:relays});
  t.after(()=>{Object.assign(walletNetwork,{bitcoinDisputesAcceptance,recoveryRelays});});
  const pending=await opening(t,"ordinary");
  const reads=t.mock.method(IDBObjectStore.prototype,"get");
  const membershipReads=()=>reads.mock.calls.filter(call=>
    call.this instanceof IDBObjectStore&&call.this.name==="members"&&call.arguments[0]===handoffDispute.trade.id).length;
  return {...pending,membershipReads};
}

test("discovery cannot restart the backup outbox while an archive check owns it",async t=>{
  const pending=await exitOpening(t);
  const entered=gate(),release=gate();
  t.after(release.open);
  const wakes=t.mock.method(RecoveryOutbox.prototype,"wake",()=>{});
  t.mock.method(RecoveryReplicas.prototype,"restore",async()=>{
    entered.open();
    await release.promise;
    throw new RecoveryFailure("unavailable","private reply",relays[0],"read-timeout");
  });
  const audit=send({method:"recovery",relays});
  await entered.promise;
  pending.release();
  const discovered=await stateAfter({method:"discover",force:true});
  t.diagnostic("held audit during discovery: outbox wake calls "+wakes.mock.callCount()+" status "+discovered.backupSync?.phase);
  assert.equal(discovered.backupSync?.phase,"checking");
  assert.equal(wakes.mock.callCount(),0);
  release.open();
  const failed=await audit;
  assert.match(failed.error!,/too long/);
  assert.equal(wakes.mock.callCount(),1,"resume the original replicas exactly once after failure");
});

test("locking during replacement closes both readers and a late audit cannot restart backups",async t=>{
  await exitOpening(t);
  const entered=gate(),release=gate();
  t.after(release.open);
  const closed=t.mock.method(RecoveryReplicas.prototype,"close");
  const wakes=t.mock.method(RecoveryOutbox.prototype,"wake");
  t.mock.method(RecoveryReplicas.prototype,"restore",async()=>{
    entered.open();
    await release.promise;
    return new Map();
  });
  const audit=send({method:"recovery",relays:[relays[0],"ws://localhost:8103"]});
  await entered.promise;
  lock();
  release.open();
  const failed=await audit;
  assert.equal(failed.state?.status,"locked");
  assert.equal((await loadWalletSettings()).replicas,undefined);
  assert.equal(closed.mock.callCount(),2);
  assert.notEqual(closed.mock.calls[0].this,closed.mock.calls[1].this);
  assert.equal(wakes.mock.callCount(),0);
});

async function archiveFixture(t:TestContext){
  const {phrase}=await opening(t,"ordinary");
  const {accountID,recovery}=deriveKeys(phrase);
  const [a,b,c]=await Promise.all([relayFixture(),relayFixture(),relayFixture()]);
  t.after(async()=>{await Promise.all([a.close(),b.close(),c.close()]);});
  t.mock.method(WriterSession.prototype,"status",async()=>{throw new Error("Coordinator unavailable");});
  const first=validateReplicas([a.url,b.url]),next=validateReplicas([b.url,c.url]);
  function copied(entity:string){
    const done=gate();
    t.after(watchRecoveryRecords(accountID,row=>{if(row.entity===entity&&!row.pending)done.open();}));
    return done.promise;
  }
  return {accountID,recovery,a,b,c,first,next,copied};
}

test("an archive read cannot undo a newer trade observation saved while checking the relays",{timeout:15000},async t=>{
  const {accountID,recovery,c,first,next,copied}=await archiveFixture(t);
  const entity="trade-context:observed";
  const save=(revision:string)=>queueRecovery(accountID,recovery,entity,{kind:"trade-context",trade:{id:"observed",revision}});
  await stateAfter({method:"recovery",relays:first});
  const initial=copied(entity);
  const old=await save("1");
  await initial;
  const updated=copied(entity);
  let observed:string|undefined;
  c.beforeRead=async()=>{
    c.beforeRead=undefined;
    observed=(await save("2")).event.id;
  };
  const checked=await stateAfter({method:"recovery",relays:next});
  assert.equal(checked.recoveryVerified,true);
  assert.ok(observed&&observed!==old.event.id);
  assert.equal((await recoveryRecord(accountID,entity))?.event.id,observed);
  await updated;
  assert.deepEqual(c.writes,[old.event.id,observed]);
});

for(const failure of ["saving locations","restoring Lightning"] as const)
test(`a failure while ${failure} keeps the displayed and saved locations aligned with the next backup`,{timeout:15000},async t=>{
  const {accountID,recovery,a,b,c,first,next,copied}=await archiveFixture(t);
  const hold=t.mock.method(RecoveryOutbox.prototype,"wake",()=>{});
  const checked=await stateAfter({method:"recovery",relays:first});
  assert.equal(checked.recoveryVerified,true);
  assert.equal(checked.marketRecoveryRequired,true);
  const pending=await queueRecovery(accountID,recovery,"trade-context:before-audit",{kind:"trade-context"});
  hold.mock.restore();
  const committed=failure==="restoring Lightning";
  let interrupted=false;
  if(committed){
    // Opening a receipt starts the same lazy Lightning owner used by restore.
    await send({method:"lightningDetails",id:"missing"});
    t.mock.method(ReceivingSession.prototype,"restore",async()=>{
      interrupted=true;
      throw new Error("Lightning record unavailable");
    });
  }else{
    const put=IDBObjectStore.prototype.put;
    t.mock.method(IDBObjectStore.prototype,"put",function(this:IDBObjectStore,value:unknown,key?:IDBValidKey){
      const request=put.call(this,value,key);
      if(this.name==="vault"&&key==="replicas"){interrupted=true;this.transaction.abort();}
      return request;
    });
  }
  const settled=copied(pending.entity);
  const failed=await send({method:"recovery",relays:next});
  assert.equal(interrupted,true);
  assert.equal(failed.state?.recoveryIssue?.kind,"check_failed");
  assert.equal(failed.state?.recoveryVerified,false);
  assert.equal(failed.state?.marketRecoveryRequired,true);
  assert.notEqual(failed.state?.backupSync?.phase,"checking");
  const saved=await loadWalletSettings();
  assert.deepEqual(saved.replicas,committed?next:first);
  assert.deepEqual(saved.recoveryLocations,committed?[...first,next[1]]:first);
  assert.deepEqual(failed.state?.relays,saved.replicas);
  assert.deepEqual(failed.state?.recoveryLocations,saved.recoveryLocations);
  await settled;

  const entity="trade-context:after-audit",finished=copied(entity);
  const record=await queueRecovery(accountID,recovery,entity,{kind:"trade-context"});
  await finished;
  // The proposed locations got the pending row during validation. If saving
  // failed, the original outbox must still finish that copy as well.
  assert.deepEqual(a.writes,committed?[]:[pending.event.id,record.event.id]);
  assert.deepEqual(c.writes,committed?[pending.event.id,record.event.id]:[pending.event.id]);
  assert.deepEqual([...new Set(b.writes)],[pending.event.id,record.event.id]);
});

test("only one dispute handoff reaches membership when the SDK wallet is still opening",async t=>{
  const pending=await exitOpening(t);
  const first=send(handoffDispute);
  await pending.entered;
  const second=send(handoffDispute);
  pending.release();
  const [owner,refused]=await Promise.all([first,second]);
  assert.equal(pending.membershipReads(),1);
  assert.match(owner.error!,/exact wallet membership/);
  assert.match(refused.error!,/exit is already running/);
  assert.match((await send(handoffDispute)).error!,/exact wallet membership/);
  assert.equal(pending.membershipReads(),2);
});

test("pausing while the wallet opens prevents the handoff from reading membership",async t=>{
  const pending=await exitOpening(t);
  const first=send(handoffDispute);
  await pending.entered;
  await stateAfter({method:"bitcoinRecovery",action:"stop",relays});
  const competing=send(handoffDispute);
  pending.release();
  assert.ok((await first).error);
  assert.match((await competing).error!,/exit is already running/);
  assert.equal(pending.membershipReads(),0);
  assert.match((await send(handoffDispute)).error!,/exact wallet membership/);
});

test("a locked wallet's late opening cannot release a new dispute handoff",async t=>{
  const pending=await exitOpening(t);
  const stale=send(handoffDispute);
  await pending.entered;
  lock();
  await stateAfter({method:"unlock",password});
  const entered=gate(),release=gate();
  t.after(release.open);
  t.mock.method(IndexedDBBatchRegistrationRepository.prototype,"getBatchRegistrationsPage",async()=>{
    entered.open();
    await release.promise;
    return {items:[]};
  });
  const fresh=send(handoffDispute);
  await entered.promise;
  pending.release();
  assert.ok((await stale).error);
  const competing=send(handoffDispute);
  release.open();
  assert.match((await competing).error!,/exit is already running/);
  assert.match((await fresh).error!,/exact wallet membership/);
  assert.equal(pending.membershipReads(),1);
});

test("recovery excludes a dispute throughout the SDK pending payment check",async t=>{
  const pending=await exitOpening(t);
  const entered=gate(),release=gate();
  t.after(release.open);
  t.mock.method(IndexedDBWalletRepository.prototype,"getWalletState",async()=>{
    entered.open();
    await release.promise;
    return {settings:{hasPendingTx:true}};
  });
  const recovery=send({method:"bitcoinRecovery",action:"prepare",relays});
  await entered.promise;
  const dispute=send(handoffDispute);
  pending.release();
  release.open();
  assert.match((await dispute).error!,/exit is already running/);
  assert.equal(pending.calls.opens,0);
  assert.match((await recovery).error!,/pending SDK payment/);
  assert.match((await send(handoffDispute)).error!,/exact wallet membership/);
});

test("pausing a queued recovery prevents it starting when the financial queue clears",async t=>{
  const pending=await exitOpening(t);
  const checks=t.mock.method(IndexedDBWalletRepository.prototype,"getWalletState",async()=>({settings:{hasPendingTx:true}}));
  const connecting=stateAfter({method:"connect"});
  await pending.entered;
  const queued=send({method:"bitcoinRecovery",action:"execute",relays});
  await stateAfter({method:"bitcoinRecovery",action:"stop",relays});
  pending.release();
  await connecting;
  assert.match((await queued).error!,/paused before it started/);
  assert.equal(checks.mock.callCount(),0);
  assert.match((await send({method:"bitcoinRecovery",action:"execute",relays})).error!,/pending SDK payment/);
  assert.equal(checks.mock.callCount(),1);
});

for(const kind of ["ordinary","maintenance"] as const)
test(`discovery joins a failed ${kind} read and connect retries with a fresh SDK wallet`,async t=>{
  const pending=await opening(t,kind);
  const connecting=send({method:"connect"});
  await pending.entered;
  const discovery=send({method:"discover",force:true});
  pending.reject();
  const [failed,joined]=await Promise.all([connecting,discovery]);
  assert.equal(failed.error,"Could not read pending "+kind);
  assert.ok(joined.error);
  const maintenance=kind==="maintenance"?1:0;
  assert.deepEqual(pending.calls,{opens:1,ordinary:1,maintenance,discoveries:0,subscriptions:0,disposed:[1]});
  const state=await stateAfter({method:"inspect"});
  assert.equal(state.connected,false);
  assert.equal(state.discoveryRequired,true);
  assert.equal(state.availableSats,undefined);
  assert.equal(state.ordinaryCheckNeeded,undefined);

  const retry=await stateAfter({method:"connect"});
  assert.equal(retry.connected,true);
  assert.equal(retry.address,"wallet-2");
  assert.equal((await stateAfter({method:"connect"})).connected,true);
  assert.deepEqual(pending.calls,{opens:2,ordinary:2,maintenance:maintenance+1,discoveries:0,subscriptions:1,disposed:[1]});
});

test("market settings are ready while discovery waits for the shared wallet connection",async t=>{
  const pending=await opening(t,"maintenance");
  const connecting=stateAfter({method:"connect"});
  await pending.entered;
  const settings=await send({method:"offerPolicy"});
  assert.equal(settings.error,undefined);
  assert.deepEqual(settings.result?.offerPolicy?.offerLimits,labOfferPolicy.offerLimits);
  const discovery=stateAfter({method:"discover",force:true});
  assert.equal(pending.calls.discoveries,0);
  pending.release();
  const [ready,discovered]=await Promise.all([connecting,discovery]);
  assert.equal(ready.connected,true);
  assert.equal(discovered.address,ready.address);
  assert.equal(discovered.discoveryVerified,true);
  assert.deepEqual(pending.calls,{opens:1,ordinary:1,maintenance:1,discoveries:1,subscriptions:1,disposed:[]});
});

test("connect retries a rejected contract subscription without reopening the initialized wallet",async t=>{
  const {calls}=await opening(t,"subscription");
  const failed=await send({method:"connect"});
  assert.equal(failed.error,"Could not read contract events");
  assert.equal(calls.subscriptions,0);
  assert.equal((await stateAfter({method:"inspect"})).connected,false);
  const retry=await stateAfter({method:"connect"});
  assert.equal(retry.connected,true);
  assert.equal(retry.address,"wallet-1");
  assert.deepEqual(calls,{opens:1,ordinary:1,maintenance:1,discoveries:0,subscriptions:1,disposed:[]});
});

test("a discovery opening completed after lock cannot replace or close the new session",async t=>{
  const pending=await opening(t,"ordinary");
  const stale=send({method:"discover",force:true});
  await pending.entered;
  lock();
  const unlocked=await stateAfter({method:"unlock",password});
  assert.equal(unlocked.status,"unlocked");
  assert.equal((await stateAfter({method:"connect"})).connected,true);
  pending.release();
  assert.ok((await stale).error);
  const state=await stateAfter({method:"connect"});
  assert.equal(state.sessionActor,unlocked.sessionActor);
  assert.equal(state.address,"wallet-2");
  assert.deepEqual(pending.calls,{opens:2,ordinary:2,maintenance:1,discoveries:0,subscriptions:1,disposed:[1]});
});
