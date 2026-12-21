import {test} from "node:test";
import assert from "node:assert/strict";
import {Subscription} from "nostr-tools/abstract-relay";
import {generateSecretKey,getPublicKey} from "nostr-tools/pure";
import {RecoveryReplicas,relayHints,recoveryBundle,configuredRecoveryRelays,relayRetryDelay} from "./recovery";
import {COORDINATOR,NETWORK} from "../protocol";
import {CoordinatorChannel} from "../service";
import {SimplePool} from "nostr-tools/pool";
import {relayFixture} from "../../test/relay-fixture";
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const flush=async()=>{for(let i=0;i<50;i++)await Promise.resolve();};

test("relay jitter bounds do not change ordinary retry timing",()=>{
 for(let attempt=0;attempt<10;attempt++){
  const base=Math.min(60000,1000*2**Math.min(attempt,6));
  assert.equal(relayRetryDelay(attempt,()=>0),base);
  assert.equal(relayRetryDelay(attempt,()=>1),Math.min(60000,Math.round(base*1.2)));
 }
});

test("resume permits one early relay probe while refusal backoff and eventual receiving remain intact",async t=>{
 t.mock.method(Math,"random",()=>1);
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),replicas=new RecoveryReplicas([a.url,b.url],key),seen=new Set<string>();
 b.disconnectOnRead=true;
 const event=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"resume",revision:1,parent:null,payload:{}}).event;b.records.set(event.id,event);
 const stop=replicas.watch(event=>seen.add(event.id));
 try{
  for(let i=0;i<100&&!b.reads.length;i++)await wait(10);assert.equal(b.reads.length,1);await wait(20);
  replicas.resume();for(let i=0;i<100&&b.reads.length<2;i++)await wait(10);assert.equal(b.reads.length,2);await wait(20);
  const healthy=a.reads.length;
  for(let i=0;i<10;i++){replicas.resume();await wait(10);}assert.equal(b.reads.length,2,"a burst cannot erase the next failure deadline");assert.equal(a.reads.length,healthy);
  b.disconnectOnRead=false;for(let i=0;i<350&&!seen.has(event.id);i++)await wait(10);
  assert.ok(seen.has(event.id));assert.equal(b.reads.length,3,"natural retry completes the interrupted subscription");
 }finally{stop();replicas.close();key.fill(0);await a.close();await b.close();}
});

test("foreground wake redials a refused route at once while healthy routes keep their subscriptions",async t=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),replicas=new RecoveryReplicas([a.url,b.url],key),seen=new Set<string>();
 b.disconnectOnRead=true;
 const event=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"wake",revision:1,parent:null,payload:{}}).event;b.records.set(event.id,event);
 let refusals=0;
 const stop=replicas.watch(event=>seen.add(event.id),undefined,()=>refusals++);
 try{
  await t.waitFor(()=>{assert.equal(a.eoses,1);assert.equal(refusals,1);});
  await wait(100);assert.equal(b.reads.length,1,"refusal backoff holds the next dial");
  // Force the redial to arrive before the independent healthy socket's probe.
  let releaseProbe!:()=>void;
  const probe=new Promise<void>(resolve=>{releaseProbe=resolve;});
  a.beforeMessage=()=>probe;
  const healthy=a.reads.length,started=performance.now();
  replicas.wake();
  await t.waitFor(()=>assert.equal(b.reads.length,2),{timeout:500});
  assert.ok(performance.now()-started<500);
  // The healthy route is probed once with an impossible id; its subscription stays.
  releaseProbe();
  await t.waitFor(()=>assert.equal(a.reads.length,healthy+1));
  assert.deepEqual(a.reads.at(-1)!.ids,["0".repeat(64)]);
  b.disconnectOnRead=false;for(let i=0;i<350&&!seen.has(event.id);i++)await wait(10);
  assert.ok(seen.has(event.id));
 }finally{stop();replicas.close();key.fill(0);await a.close();await b.close();}
});

test("coordinator and backup sockets stay separate and resume probes only the failed route",async t=>{
 const f=await relayFixture(),b=await relayFixture(),pool=new SimplePool({enablePing:false,enableReconnect:false});
 const channel=new CoordinatorChannel({network:NETWORK,coordinator:COORDINATOR,service:getPublicKey(generateSecretKey()),relays:[f.url]},pool,false);
 const key=generateSecretKey(),replicas=new RecoveryReplicas([f.url,b.url],key),seen=new Set<string>();
 const stop=replicas.watch(event=>seen.add(event.id));
 try{
  await t.waitFor(()=>{assert.equal(f.eoses,2);assert.equal(b.eoses,1);});
  const idle={sockets:f.activeSockets,subscriptions:f.activeSubscriptions,req:f.reads.length,eose:f.eoses};assert.equal(idle.sockets,2);assert.equal(idle.subscriptions,2);
  for(let i=0;i<8;i++){channel.resume();replicas.resume();}await wait(30);assert.equal(f.reads.length,idle.req,"healthy sockets/subscriptions are retained");
  f.disconnectOnRead=true;f.disconnect();await wait(8500);
  f.disconnectOnRead=false;const started=performance.now(),reads=f.reads.length,healthy=b.reads.length;
  channel.resume();replicas.resume();
  for(let i=0;i<100&&f.reads.length===reads;i++)await wait(10);
  assert.ok(f.reads.length>reads);assert.ok(performance.now()-started<1000);
  await t.waitFor(()=>{assert.equal(f.activeSockets,2);assert.equal(f.activeSubscriptions,2);});
  assert.equal(b.reads.length,healthy);
  channel.close();const event=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"shared",revision:1,parent:null,payload:{}}).event;f.publish(event);
  for(let i=0;i<100&&!seen.has(event.id);i++)await wait(10);assert.ok(seen.has(event.id),"closing the channel cannot close backup sockets");
  console.info(JSON.stringify({fixture:"overlapping service/recovery route",idle,attemptsDuringFailure:reads-idle.req,resumeToReadMs:Math.round(performance.now()-started),healthyFollowups:b.reads.length-healthy}));
 }finally{stop();channel.close();replicas.close();pool.destroy();key.fill(0);await f.close();await b.close();}
});

test("a silent real nostr subscription never announces readiness or resets reconnect backoff",async t=>{
 t.mock.timers.enable({apis:["setTimeout","Date"],now:0});
 const starts:number[]=[],ready:number[]=[],disconnects:number[]=[];
 const connection={connected:true,ongoingOperations:0,openSubs:new Map(),send:async()=>{},scheduleIdleClose:()=>{}};
 const pool={ensureRelay:async()=>{
  starts.push(Date.now());
  return {...connection,subscribe:(filters:any,handlers:any)=>{
   const subscription=new Subscription(connection as never,String(starts.length),filters,handlers);
   connection.openSubs.set(subscription.id,subscription);subscription.fire();return subscription;
  }};
 }};
 const stop=relayHints(pool as never,["ws://127.0.0.1:1"],()=>false,()=>({kinds:[1059]}),()=>{},undefined,()=>disconnects.push(Date.now()),()=>ready.push(Date.now()));
 try{
  await flush();for(let i=0;i<40;i++){t.mock.timers.tick(1000);await flush();}
  assert.deepEqual(ready,[],"synthetic EOSE is not relay communication");
  assert.ok(starts.length<=5,JSON.stringify(starts));assert.ok(disconnects.length>=3);
  assert.ok(starts[2]-starts[1]>starts[1]-starts[0],"silent retries retain exponential backoff");
  const before=starts.length;stop();t.mock.timers.tick(120000);await flush();assert.equal(starts.length,before);
 }finally{stop();}
});

test("publication retries share route backoff while exact records progress on healthy replicas",async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),replicas=new RecoveryReplicas([a.url,b.url],key);
 b.rejectWrites=true;
 const first=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"first",revision:1,parent:null,payload:{fixture:true}}).event;
 const second=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"second",revision:1,parent:null,payload:{fixture:true}}).event;
 try{
  const retained=await replicas.replicate(first,[]);assert.deepEqual(retained,[replicas.relays[0]]);
  assert.equal(b.writes.length,1);const before=JSON.stringify(first);
  const fresh=await Promise.race([replicas.replicate(second,[]),wait(500).then(()=>undefined)]);
  assert.deepEqual(fresh,[replicas.relays[0]],"healthy copies must finish without waiting for failed-route backoff");
  await replicas.replicate(first,retained);assert.equal(b.writes.length,1,"fresh work cannot restart failed publication early");
  assert.equal(a.records.size,2);b.rejectWrites=false;await wait(1250);
  assert.equal((await replicas.replicate(first,retained)).length,2);assert.equal((await replicas.replicate(second,fresh!)).length,2);
  assert.equal(JSON.stringify(first),before);assert.deepEqual(b.records.get(first.id),first);
 }finally{replicas.close();key.fill(0);await a.close();await b.close();}
});

test("background readback returns healthy copies when another checkpoint starts route backoff",async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),replicas=new RecoveryReplicas([a.url,b.url],key);
 const record=(entity:string)=>recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload:{fixture:true}}).event;
 const first=record("background"),second=record("checkpoint");
 let release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 b.beforeMessage=async message=>{if(message[0]==="EVENT"&&(message[1] as {id:string}).id===first.id){entered();await held;}};
 try{
  const pending=replicas.replicate(first,[]);await started;
  b.hideRecords=true;await assert.rejects(replicas.checkpoint(second));b.hideRecords=false;release();
  const retained=await Promise.race([pending,wait(500).then(()=>undefined)]);
  assert.deepEqual(retained,[replicas.relays[0]],"background verification must not wait out another operation's cooldown");
  await wait(1250);assert.equal((await replicas.replicate(first,retained!)).length,2);
  assert.deepEqual(b.records.get(first.id),first,"retry preserves the exact acknowledged record");
 }finally{release();replicas.close();key.fill(0);await a.close();await b.close();}
});

test("rejected authentication retries a fresh isolated connection without a reload",async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),recipient=getPublicKey(key);
 b.requireAuth=true;b.rejectAuth=true;const replicas=new RecoveryReplicas([a.url,b.url],key),seen=new Set<string>();
 b.authRequiredReason="auth-required: requested filter requires authentication";
 const event=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"retry",revision:1,parent:null,payload:{}}).event;
 b.records.set(event.id,event);
 const stop=replicas.watch(event=>seen.add(event.id));
 try{
  for(let i=0;i<60&&!b.authAttempts;i++)await wait(50);assert.ok(b.authAttempts>0);b.rejectAuth=false;
  for(let i=0;i<150&&!seen.has(event.id);i++)await wait(100);
  assert.ok(seen.has(event.id));assert.ok(b.authAttempts>=2);assert.ok(b.connections>=2);
  assert.equal(b.auths[0]!.event.pubkey,recipient);assert.equal(a.authAttempts,0);
 }finally{stop();replicas.close();key.fill(0);await a.close();await b.close();}
});

test("configured recovery resolves the app route before saving exact wallet routes",()=>{
  const publicRelays=["wss://relay.primal.net","wss://relay.ditto.pub"];
  assert.deepEqual(configuredRecoveryRelays(["/relay",...publicRelays],"https://wallet.example"),["wss://wallet.example/relay",...publicRelays.map(url=>url+"/")]);
  assert.equal(configuredRecoveryRelays(["/relay",...publicRelays],"http://127.0.0.1:8195")[0],"ws://127.0.0.1:8195/relay");
  const installed="wss://relay.wallet.example:8197/";
  assert.equal(configuredRecoveryRelays(["/relay",...publicRelays],"https://tauri.localhost",installed)[0],installed);
  assert.deepEqual(configuredRecoveryRelays(publicRelays,"https://tauri.localhost",installed),publicRelays.map(url=>url+"/"));
  assert.throws(()=>configuredRecoveryRelays(["//foreign.example/relay",...publicRelays],"https://wallet.example"));
  assert.throws(()=>configuredRecoveryRelays(["/relay",...publicRelays],"http://wallet.example"));
  assert.throws(()=>configuredRecoveryRelays(["/relay","wss://wallet.example/relay"],"https://wallet.example"));
 });

test("resume preserves a healthy backup watch while a peer fails",async t=>{
 t.mock.method(Math,"random",()=>1);
 const key=generateSecretKey();
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url],key);
 const seen=new Set<string>();
 const stop=replicas.watch(event=>seen.add(event.id));
 try{
  for(let i=0;i<150&&(a.eoses<1||b.eoses<1);i++)await wait(10);
  assert.ok(a.eoses>0&&b.eoses>0);await wait(80);b.disconnectOnRead=true;b.disconnect();
  for(let i=0;i<200&&b.connections<2;i++)await wait(10);await wait(80);
  const before={healthyReads:a.reads.length,failedReads:b.reads.length,sockets:a.activeSockets};
  replicas.resume();await wait(150);
  const after={healthyReads:a.reads.length,failedReads:b.reads.length,sockets:a.activeSockets};
  console.info(JSON.stringify({fixture:"backup watch resume",before,after}));
  assert.equal(after.healthyReads,before.healthyReads);assert.equal(after.sockets,1);
  b.disconnectOnRead=false;
  const event=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"missed",revision:1,parent:null,payload:{}}).event;
  b.records.set(event.id,event);
  // Initial disconnect, natural retry and the failed resume consume three
  // failures. Its existing third backoff reaches 4.8s with maximum jitter;
  // the old 4.5s observation budget could reject a correctly scheduled retry.
  const retryBy=Date.now()+relayRetryDelay(2,()=>1)+500;
  while(Date.now()<retryBy&&!seen.has(event.id))await wait(10);
  assert.ok(seen.has(event.id),"failed route catches up automatically");assert.equal(a.reads.length,before.healthyReads);
 }finally{stop();replicas.close();key.fill(0);await a.close();await b.close();}
});

test("a fresh reader restores encrypted backups from stock and authenticated relays without a coordinator",
 {skip:!process.env.ARKET_SERVICE_RELAYS},async t=>{
  const secondary=await relayFixture(),key=generateSecretKey();
  secondary.requireAuth=true;
  const route=[process.env.ARKET_SERVICE_RELAYS!.split(",")[0]!,secondary.url];
  const writer=new RecoveryReplicas(route,key),reader=new RecoveryReplicas(route,key);
  const entity=`trade-context:${crypto.randomUUID()}`;
  const record={domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload:{kind:"trade-context",trade:{id:entity}}} as const;
  const fetch=t.mock.method(globalThis,"fetch",async()=>{throw Error("coordinator unavailable");});
  try{
   const event=recoveryBundle(key,record).event;
   await writer.checkpoint(event);
   writer.close();
   const heads=await reader.restore();
   assert.deepEqual(heads.get(entity)?.record,record);
   assert.equal(fetch.mock.callCount(),0);
   assert.ok(secondary.records.has(event.id));
   assert.ok(secondary.auths.length>=2);
   assert.ok(secondary.auths.every(auth=>auth.event.pubkey===getPublicKey(key)));
  }finally{reader.close();writer.close();key.fill(0);await secondary.close();}
 });
