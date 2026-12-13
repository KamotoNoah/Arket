import "fake-indexeddb/auto";
import {IDBFactory} from "fake-indexeddb";
import assert from "node:assert/strict";
import {after,test,type TestContext} from "node:test";
import {setImmediate} from "node:timers/promises";
import {IndexedDBIntentRepository,Wallet} from "@arkade-os/sdk";
import {emptyArkBalance} from "../../test/ark-fixture";
import {configureWalletNetwork,walletNetwork} from "./ark";
import {newPhrase} from "./keys";
import type {WalletCommand,WalletReply} from "./types";

// Send commands through the worker's real message handler, including the
// independent discovery path that can join a queued connect during startup.
type Reply={id:string;result?:WalletReply;error?:string};
const requests=new Map<string,(reply:Reply)=>void>();
const location=new URL("http://localhost");
const previous=Object.getOwnPropertyDescriptor(globalThis,"self");
Object.assign(globalThis,{self:{location,postMessage(reply:Reply){
  requests.get(reply.id)?.(reply);
  requests.delete(reply.id);
}}});
after(()=>{if(previous)Object.defineProperty(globalThis,"self",previous);else Reflect.deleteProperty(globalThis,"self");});
await configureWalletNetwork(async()=>({fixture:true,signer:walletNetwork.signer,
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
  t.mock.method(IndexedDBIntentRepository.prototype,"getBatchRegistrationsPage",async()=>{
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
  const restored=await stateAfter({method:"restore",phrase:newPhrase(),password});
  assert.equal(restored.status,"unlocked");
  return {calls,entered:entered.promise,release:release.open,reject:()=>{fail=true;release.open();}};
}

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
  assert.equal(state.inputBindingsKnown,undefined);
  assert.equal(state.ordinaryCheckNeeded,undefined);

  const retry=await stateAfter({method:"connect"});
  assert.equal(retry.connected,true);
  assert.equal(retry.address,"wallet-2");
  assert.equal((await stateAfter({method:"connect"})).connected,true);
  assert.deepEqual(pending.calls,{opens:2,ordinary:2,maintenance:maintenance+1,discoveries:0,subscriptions:1,disposed:[1]});
});

test("concurrent discovery waits for connect and uses its initialized wallet",async t=>{
  const pending=await opening(t,"maintenance");
  const connecting=stateAfter({method:"connect"});
  await pending.entered;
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
