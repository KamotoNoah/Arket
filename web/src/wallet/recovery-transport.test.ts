import {test} from "node:test";
import assert from "node:assert/strict";
import {Subscription} from "nostr-tools/abstract-relay";
import {finalizeEvent,generateSecretKey,getPublicKey} from "nostr-tools/pure";
import {RecoveryReplicas,relayHints,recoveryEvent,configuredRecoveryRelays,relayRetryDelay} from "./recovery";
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
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),seen=new Set<string>();
 b.disconnectOnRead=true;
 const event=recoveryEvent(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"resume",revision:1,parent:null,payload:{}});b.records.set(event.id,event);
 const stop=replicas.watch(getPublicKey(key),event=>seen.add(event.id));
 try{
  for(let i=0;i<100&&!b.reads.length;i++)await wait(10);assert.equal(b.reads.length,1);await wait(20);
  replicas.resume();for(let i=0;i<100&&b.reads.length<2;i++)await wait(10);assert.equal(b.reads.length,2);await wait(20);
  const healthy=a.reads.length;
  for(let i=0;i<10;i++){replicas.resume();await wait(10);}assert.equal(b.reads.length,2,"a burst cannot erase the next failure deadline");assert.equal(a.reads.length,healthy);
  b.disconnectOnRead=false;for(let i=0;i<350&&!seen.has(event.id);i++)await wait(10);
  assert.ok(seen.has(event.id));assert.equal(b.reads.length,3,"natural retry completes the interrupted subscription");
 }finally{stop();replicas.close();key.fill(0);await a.close();await b.close();}
});

test("foreground wake redials a refused route at once while healthy routes keep their subscriptions",async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),seen=new Set<string>();
 b.disconnectOnRead=true;
 const event=recoveryEvent(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"wake",revision:1,parent:null,payload:{}});b.records.set(event.id,event);
 const stop=replicas.watch(getPublicKey(key),event=>seen.add(event.id));
 try{
  for(let i=0;i<100&&!b.reads.length;i++)await wait(10);assert.equal(b.reads.length,1);
  await wait(100);assert.equal(b.reads.length,1,"refusal backoff holds the next dial");
  const healthy=a.reads.length,started=performance.now();
  replicas.wake();
  for(let i=0;i<40&&b.reads.length<2;i++)await wait(10);
  assert.equal(b.reads.length,2);assert.ok(performance.now()-started<500);
  // The healthy route is probed once with an impossible id; its subscription stays.
  assert.equal(a.reads.length,healthy+1);assert.deepEqual(a.reads.at(-1)!.ids,["0".repeat(64)]);
  b.disconnectOnRead=false;for(let i=0;i<350&&!seen.has(event.id);i++)await wait(10);
  assert.ok(seen.has(event.id));
 }finally{stop();replicas.close();key.fill(0);await a.close();await b.close();}
});

test("shared public pool retains independent consumers and resume probes only a failed route",async()=>{
 const f=await relayFixture(),b=await relayFixture(),pool=new SimplePool({enablePing:false,enableReconnect:false});
 const channel=new CoordinatorChannel({network:"mutinynet",service:getPublicKey(generateSecretKey()),relays:[f.url]},pool,false);
 const replicas=new RecoveryReplicas([f.url,b.url],pool),key=generateSecretKey(),seen=new Set<string>();
 const stop=replicas.watch(getPublicKey(key),event=>seen.add(event.id));
 try{
  await wait(300);const idle={sockets:f.activeSockets,subscriptions:f.activeSubscriptions,req:f.reads.length,eose:f.eoses};assert.equal(idle.sockets,1);assert.equal(idle.subscriptions,2);
  for(let i=0;i<8;i++){channel.resume();replicas.resume();}await wait(30);assert.equal(f.reads.length,idle.req,"healthy sockets/subscriptions are retained");
  f.disconnectOnRead=true;f.disconnect();await wait(8500);
  f.disconnectOnRead=false;const started=performance.now(),reads=f.reads.length,healthy=b.reads.length;
  channel.resume();replicas.resume();
  for(let i=0;i<100&&f.reads.length===reads;i++)await wait(10);
  assert.ok(f.reads.length>reads);assert.ok(performance.now()-started<1000);assert.equal(b.reads.length,healthy);
  channel.close();const event=recoveryEvent(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"shared",revision:1,parent:null,payload:{}});f.publish(event);
  for(let i=0;i<100&&!seen.has(event.id);i++)await wait(10);assert.ok(seen.has(event.id),"closing the channel cannot close borrowed recovery sockets");
  console.info(JSON.stringify({fixture:"overlapping service/recovery route",idle,attemptsDuringFailure:reads-idle.req,resumeToReadMs:Math.round(performance.now()-started),healthyFollowups:b.reads.length-healthy}));
 }finally{stop();channel.close();replicas.close();pool.destroy();key.fill(0);await f.close();await b.close();}
});

test("a failed delivery route does not amplify healthy catch-up and recovers on its own route",async()=>{
 const recipient=getPublicKey(generateSecretKey()),counts:number[]=[];
 for(const failed of [false,true]){
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
  b.disconnectOnRead=failed;const seen=new Set<string>();let incomplete=0;
  const stop=replicas.watchDeliveries([recipient],event=>{seen.add(event.id);},()=>incomplete++);
  try{
   await wait(8000);counts.push(a.reads.length);
   if(failed){
    assert.ok(incomplete>0);b.disconnectOnRead=false;
    const event=finalizeEvent({kind:1059,tags:[["p",recipient]],created_at:Math.floor(Date.now()/1000),content:"fixture"},generateSecretKey());
    b.records.set(event.id,event);
    for(let i=0;i<150&&!seen.has(event.id);i++)await wait(100);
    assert.ok(seen.has(event.id),"failed route eventually catches up without reloading");
   }
  }finally{stop();replicas.close();await a.close();await b.close();}
 }
 assert.equal(counts[0],2);assert.equal(counts[1],counts[0],"disconnects must not reread the healthy route");
 console.info(JSON.stringify({fixture:"eight-second route isolation",healthyReads:counts[0],healthyReadsWithFailedPeer:counts[1]}));
});

test("delivery coverage waits for every relay and ignores pre-reconnect walks",async()=>{
 const replicas=new RecoveryReplicas(["ws://127.0.0.1:31001","ws://127.0.0.1:31002"]);
 const recipients=Array.from({length:65},(_,index)=>index.toString(16).padStart(64,"0"));
 const live:{disconnect:()=>void;ready:()=>void}[]=[],walks:{finish:(failed?:boolean)=>void}[]=[];
 const transport=replicas as unknown as {
  hints:(filter:unknown,event:unknown,gap:unknown,disconnect:()=>void,seen:unknown,ready:()=>void)=>()=>void;
  walkRelay:(relay:string,group:string[],emit:unknown,incomplete:()=>void)=>Promise<void>;
 };
 transport.hints=(_filter,_event,_gap,disconnect,_seen,ready)=>{live.push({disconnect,ready});return ()=>{};};
 transport.walkRelay=(_relay,_group,_emit,incomplete)=>new Promise(resolve=>{
  walks.push({finish:(failed=false)=>{if(failed)incomplete();resolve();}});
 });
 const gaps:string[][]=[],checked:string[][]=[];
 const stop=replicas.watchDeliveries(recipients,()=>{},group=>gaps.push(group),undefined,group=>checked.push(group));
 try{
  live[0]!.ready();live[1]!.ready();
  walks[0]!.finish();walks[1]!.finish();walks[2]!.finish(true);walks[3]!.finish();
  await flush();
  assert.deepEqual(gaps,[recipients.slice(0,64)]);
  assert.deepEqual(checked,[recipients.slice(64)],"the other recipient group has full coverage");
  checked.length=0;

  stop.resume(); // Only the second relay's failed group needs a retry.
  assert.equal(walks.length,5);
  live[0]!.disconnect();
  walks[4]!.finish();await flush();
  assert.deepEqual(checked,[],"one successful relay cannot erase a peer's live gap");
  live[0]!.ready();
  live[0]!.disconnect();live[0]!.ready();
  walks[5]!.finish();walks[6]!.finish();await flush();
  assert.deepEqual(checked,[],"an older walk cannot clear a newer gap");
  walks[7]!.finish();walks[8]!.finish();await flush();
  assert.deepEqual(checked.flat(),recipients,"a completed empty search can clear the warning");
 }finally{stop();replicas.close();}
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

test("AUTH-required delivery catch-up isolates trade keys and reconnects without changing stored wraps",async()=>{
 const a=await relayFixture(),b=await relayFixture();b.requireAuth=true;
 const replicas=new RecoveryReplicas([a.url,b.url]),keys=[generateSecretKey(),generateSecretKey()],recipients=keys.map(getPublicKey);
 const events=recipients.map(recipient=>finalizeEvent({kind:1059,tags:[["p",recipient]],created_at:Math.floor(Date.now()/1000),content:"fixture"},generateSecretKey()));
 for(const event of events)b.records.set(event.id,event);
 const seen=new Set<string>();let stopped=false;
 const stop=replicas.watchDeliveries(recipients,event=>{assert.equal(stopped,false);seen.add(event.id);},()=>{},async(recipient,event)=>{
  assert.equal(stopped,false);const key=keys[recipients.indexOf(recipient)];assert.ok(key);return finalizeEvent(event,key);
 });
 try{
  for(let i=0;i<150&&seen.size<2;i++)await wait(100);
  assert.deepEqual(seen,new Set(events.map(event=>event.id)));
  assert.ok(b.auths.length>=2);const identities=new Map<number,Set<string>>();
  for(const auth of b.auths){const set=identities.get(auth.connection)??new Set();set.add(auth.event.pubkey);identities.set(auth.connection,set);}
  for(const [connection,set]of identities){
   assert.equal(set.size,1,"one trade identity per authenticated socket");
   for(const read of b.recipientReads.filter(read=>read.connection===connection))assert.deepEqual(read.recipients,[...set]);
  }
  const healthy=a.reads.length;b.disconnect();
  const later=finalizeEvent({...events[0],content:"later"},generateSecretKey());b.records.set(later.id,later);
  for(let i=0;i<150&&!seen.has(later.id);i++)await wait(100);
  assert.ok(seen.has(later.id));assert.equal(a.reads.length,healthy,"AUTH reconnect is route scoped");
  const live=finalizeEvent({...events[0],content:"live after reconnect"},generateSecretKey());
  b.publish(live);for(let i=0;i<40&&!seen.has(live.id);i++)await wait(50);
  assert.ok(seen.has(live.id),"the reauthenticated live subscription stays fresh");
  assert.equal(a.writes.length+b.writes.length,0,"authentication does not republish delivery data");
  stopped=true;stop();const before=b.reads.length;await wait(1500);assert.equal(b.reads.length,before);
 }finally{stopped=true;stop();replicas.close();keys.forEach(key=>key.fill(0));await a.close();await b.close();}
});

test("publication retries share route backoff while exact records progress on healthy replicas",async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
 b.rejectWrites=true;
 const first=recoveryEvent(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"first",revision:1,parent:null,payload:{fixture:true}});
 const second=recoveryEvent(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"second",revision:1,parent:null,payload:{fixture:true}});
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
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
 const record=(entity:string)=>recoveryEvent(key,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload:{fixture:true}});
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

test("a refused subscription stays incomplete while healthy delivery and account replacement progress",async()=>{
 const a=await relayFixture(),b=await relayFixture();b.requireAuth=true;
 const replicas=new RecoveryReplicas([a.url,b.url]),recipient=getPublicKey(generateSecretKey());let incomplete=0,oldCalls=0;
 const stop=replicas.watchDeliveries([recipient],()=>{oldCalls++;},()=>incomplete++);
 try{
  for(let i=0;i<40&&!incomplete;i++)await wait(50);assert.ok(incomplete>0);
  stop();const stale=oldCalls,seen=new Set<string>();
  const next=replicas.watchDeliveries([recipient],event=>{seen.add(event.id);});
  const event=finalizeEvent({kind:1059,tags:[["p",recipient]],created_at:Math.floor(Date.now()/1000),content:"new session"},generateSecretKey());
  a.publish(event);for(let i=0;i<40&&!seen.has(event.id);i++)await wait(50);
  assert.ok(seen.has(event.id));assert.equal(oldCalls,stale);next();
 }finally{stop();replicas.close();await a.close();await b.close();}
});

test("stopping delivery during route backoff cancels queued catch-up before disclosure",async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);b.disconnectOnRead=true;
 try{
  await assert.rejects(replicas.readEvents(b.url+"/",{kinds:[1059],limit:1}));const reads=b.reads.length;
  b.disconnectOnRead=false;
  const stop=replicas.watchDeliveries([getPublicKey(generateSecretKey())],()=>assert.fail("stopped callback"));stop();
  await wait(1300);assert.equal(b.reads.length,reads,"a stopped walk must not open its queued query");
 }finally{replicas.close();await a.close();await b.close();}
});

test("rejected authentication retries a fresh isolated connection without a reload",async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),recipient=getPublicKey(key);
 b.requireAuth=true;b.rejectAuth=true;const replicas=new RecoveryReplicas([a.url,b.url]),seen=new Set<string>();
 b.authRequiredReason="auth-required: requested filter requires authentication";
 const event=finalizeEvent({kind:1059,tags:[["p",recipient]],created_at:Math.floor(Date.now()/1000),content:"retained"},generateSecretKey());b.records.set(event.id,event);
 const stop=replicas.watchDeliveries([recipient],event=>{seen.add(event.id);},()=>{},async(_recipient,template)=>finalizeEvent(template,key));
 try{
  for(let i=0;i<60&&!b.authAttempts;i++)await wait(50);assert.ok(b.authAttempts>0);b.rejectAuth=false;
  for(let i=0;i<150&&!seen.has(event.id);i++)await wait(100);
  assert.ok(seen.has(event.id));assert.ok(b.authAttempts>=2);assert.ok(b.connections>=3);
 }finally{stop();replicas.close();key.fill(0);await a.close();await b.close();}
});

 test("configured recovery resolves the app route before saving exact wallet/operator routes",()=>{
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

for(const delivery of [false,true])test(`resume profile preserves completed healthy ${delivery?"delivery groups":"backup watch"} while a peer fails`,async t=>{
 t.mock.method(Math,"random",()=>1);
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
 const keys=Array.from({length:3},generateSecretKey),recipients=keys.map(getPublicKey),seen=new Set<string>();
 const stop=delivery?replicas.watchDeliveries(recipients,event=>{seen.add(event.id);}):replicas.watch(recipients[0]!,event=>seen.add(event.id));
 try{
  for(let i=0;i<150&&(a.eoses<(delivery?2:1)||b.eoses<(delivery?2:1));i++)await wait(10);
  assert.ok(a.eoses>0&&b.eoses>0);await wait(80);b.disconnectOnRead=true;b.disconnect();
  for(let i=0;i<200&&b.connections<2;i++)await wait(10);await wait(80);
  const before={healthyReads:a.reads.length,failedReads:b.reads.length,sockets:a.activeSockets};
  replicas.resume();await wait(150);
  const after={healthyReads:a.reads.length,failedReads:b.reads.length,sockets:a.activeSockets};
  console.info(JSON.stringify({fixture:delivery?"delivery resume, three recipients":"backup watch resume",before,after}));
  assert.equal(after.healthyReads,before.healthyReads);assert.equal(after.sockets,1);
  b.disconnectOnRead=false;
  const event=delivery?finalizeEvent({kind:1059,tags:[["p",recipients[2]!]],created_at:Math.floor(Date.now()/1000),content:"fixture"},keys[0]!):
   recoveryEvent(keys[0]!,{domain:"arket.recovery.v2",network:"mutinynet",entity:"missed",revision:1,parent:null,payload:{}});
  b.records.set(event.id,event);
  // Initial disconnect, natural retry and the failed resume consume three
  // failures. Its existing third backoff reaches 4.8s with maximum jitter;
  // the old 4.5s observation budget could reject a correctly scheduled retry.
  const retryBy=Date.now()+relayRetryDelay(2,()=>1)+500;
  while(Date.now()<retryBy&&!seen.has(event.id))await wait(10);
  assert.ok(seen.has(event.id),"failed route catches up automatically");assert.equal(a.reads.length,before.healthyReads);
 }finally{stop();replicas.close();keys.forEach(key=>key.fill(0));await a.close();await b.close();}
});

test("delivery resume retains admission backpressure and leaves another completed recipient group alone",async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
 const keys=Array.from({length:65},generateSecretKey),recipients=keys.map(getPublicKey);
 const event=finalizeEvent({kind:1059,tags:[["p",recipients[0]!]],created_at:Math.floor(Date.now()/1000),content:"fixture"},keys[0]!);
 a.records.set(event.id,event);b.disconnectOnRead=true;let held=true,accepted=0,refused=0;
 const stop=replicas.watchDeliveries(recipients,value=>{if(value.id!==event.id)return;if(held){refused++;return false;}accepted++;});
 try{
  for(let i=0;i<150&&(!refused||a.eoses<2);i++)await wait(10);await wait(100);
  assert.ok(refused>0);const reads=a.reads.length,completeGroupReads=a.reads.filter(filter=>filter["#p"]?.length===1).length;
  for(let i=0;i<10;i++){replicas.resume();await wait(10);}await wait(150);
  assert.equal(a.reads.length,reads,"resume cannot erase the admission retry deadline");assert.equal(accepted,0);
  held=false;for(let i=0;i<350&&!accepted;i++)await wait(10);assert.equal(accepted,1);
  assert.equal(a.reads.filter(filter=>filter["#p"]?.length===1).length,completeGroupReads,"retry targets the refused group, not its healthy neighbor");
  console.info(JSON.stringify({fixture:"delivery held admission",recipients:65,healthyCompletedGroupExtraReads:0,resumeExtraReads:0,acceptedAfterRetry:accepted}));
 }finally{stop();replicas.close();keys.forEach(key=>key.fill(0));await a.close();await b.close();}
});

const eventually=async(check:()=>boolean,ms=5000)=>{
 const end=Date.now()+ms;while(!check()&&Date.now()<end)await wait(10);assert.ok(check(),"delivery fixture did not converge");
};

for(const ordering of ["history first","reconnect first","before initial EOSE"] as const)
test(`600 stored deliveries survive subscription-only CLOSED: ${ordering}`,{timeout:22000},async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),recipient=getPublicKey(key);
 const now=Math.floor(Date.now()/1000),events=Array.from({length:600},(_,i)=>finalizeEvent({kind:1059,tags:[["p",recipient]],created_at:now-i,content:`fixture ${i}`},key));
 let liveID="",requests=0,entered=false,gaps=0,release!:()=>void,releaseLive!:()=>void;
 const held=new Promise<void>(resolve=>release=resolve),live=new Promise<void>(resolve=>releaseLive=resolve);
 a.beforeMessage=async message=>{if(message[0]==="REQ"&&++requests===1)liveID=String(message[1]);};
 a.beforeRead=async filter=>{
  const ordinal=a.reads.length;
  if(ordinal===1)await live;
  else if(ordinal===2){
   // The fixture reads its records after this hook resolves. Preserve the
   // original empty snapshot even if the new live page arrives first, so
   // only a fresh history walk can recover the tail beyond the live limit.
   filter.until=now-events.length;
   entered=true;
   await held;
  }
 };
 const seen=new Set<string>();let stop=replicas.watchDeliveries([recipient],event=>{seen.add(event.id);},()=>gaps++);
 try{
  await eventually(()=>entered&&b.eoses>=2);
  if(ordering!=="before initial EOSE"){releaseLive();await eventually(()=>a.eoses===1);}
  a.closeSubscription(liveID);await eventually(()=>gaps>0);
  const healthy=b.reads.length;
  if(ordering!=="reconnect first"){
   release();await eventually(()=>a.eoses===(ordering==="before initial EOSE"?1:2));await wait(30);
   assert.equal(a.reads.length,2,"the older history read finishes before resubscription");
   for(const event of events)a.records.set(event.id,event);
  }else{
   for(const event of events)a.records.set(event.id,event);
   await eventually(()=>a.eoses===2); // New live EOSE while the old walk is held.
   release();
  }
  const end=Date.now()+6000;while(seen.size<600&&Date.now()<end)await wait(10);
  const automatic=seen.size,counts={reads:a.reads.length,healthyBefore:healthy,healthyAfter:b.reads.length};
  assert.equal(b.reads.length,healthy,"repair stays on the affected route");
  if(automatic<600){stop();stop=replicas.watchDeliveries([recipient],event=>{seen.add(event.id);});await eventually(()=>seen.size===600);}
  console.info(JSON.stringify({fixture:"delivery reconnect gap",ordering,automatic,replacementControl:seen.size,stored:600,...counts}));
  assert.equal(automatic,600,"an older completion cannot erase the newer coverage gap");
  assert.ok(a.reads.slice(3).some(filter=>filter.until!==undefined),"a new history walk paged beyond the live result");
 }finally{releaseLive();release();stop();replicas.close();key.fill(0);await a.close();await b.close();}
});

test("600 deliveries catch up after socket loss while its old history read is held",{timeout:15000},async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),recipient=getPublicKey(key);
 let entered=false,release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);
 a.beforeRead=async()=>{if(a.reads.length===2){entered=true;await held;}};
 const seen=new Set<string>(),stop=replicas.watchDeliveries([recipient],event=>{seen.add(event.id);});
 try{
  await eventually(()=>entered&&a.eoses===1&&b.eoses>=2);const healthy=b.reads.length;a.disconnect();
  for(let i=0,now=Math.floor(Date.now()/1000);i<600;i++){const event=finalizeEvent({kind:1059,tags:[["p",recipient]],created_at:now-i,content:`fixture ${i}`},key);a.records.set(event.id,event);}
  release();await eventually(()=>seen.size===600,8000);assert.equal(b.reads.length,healthy);
 }finally{release();stop();replicas.close();key.fill(0);await a.close();await b.close();}
});

test("stopping and replacing a receiver during a coverage gap rejects its old history completion",{timeout:15000},async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),recipient=getPublicKey(key);
 let liveID="",requests=0,entered=false,release!:()=>void,stopped=false,late=0;
 const held=new Promise<void>(resolve=>release=resolve);a.beforeMessage=async message=>{if(message[0]==="REQ"&&++requests===1)liveID=String(message[1]);};
 a.beforeRead=async()=>{if(a.reads.length===2){entered=true;await held;}};
 let stop=replicas.watchDeliveries([recipient],()=>{if(stopped)late++;});
 try{
  await eventually(()=>entered&&a.eoses===1);a.closeSubscription(liveID);stop();stopped=true;
  for(let i=0,now=Math.floor(Date.now()/1000);i<600;i++){const event=finalizeEvent({kind:1059,tags:[["p",recipient]],created_at:now-i,content:`fixture ${i}`},key);a.records.set(event.id,event);}
  const seen=new Set<string>();stop=replicas.watchDeliveries([recipient],event=>{seen.add(event.id);});
  release();await eventually(()=>seen.size===600,8000);await wait(50);assert.equal(late,0);
 }finally{release();stop();replicas.close();key.fill(0);await a.close();await b.close();}
});
