import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {test, type TestContext} from "node:test";
import {setImmediate as settle} from "node:timers/promises";
import {generateSecretKey, type Event} from "nostr-tools/pure";
import {NETWORK} from "../protocol";
import {RecoveryReplicas, recoveryBundle} from "./recovery";
import {checkpointRecovery, queueRecovery, recoveryRecord, retainRecoveryReplica, saveDispatch, watchRecoveryRecords} from "./recovery-store";
import {RecoveryFailure} from "./types";

function checkpointFixture(t:TestContext, bytes=0){
  t.mock.timers.enable({apis:["Date","setTimeout"],now:10000});
  const key=generateSecretKey();
  const replicas=new RecoveryReplicas(["wss://first.invalid/","wss://second.invalid/"], key);
  const abort=new AbortController();
  t.after(()=>{replicas.close();key.fill(0);});
  const {event,parts=[]}=recoveryBundle(key,{domain:"arket.recovery.v2",network:NETWORK,
    entity:"bitcoin-preparation:fixture",revision:1,parent:null,
    payload:{fixture:bytes?randomBytes(bytes).toString("hex"):"saved"}});
  const routes=replicas.relays.map(()=>({
    writes:[] as Event[],stored:new Map<string,Event>(),reads:0,
    loseAck:(_event:Event):boolean=>false,disconnect:false,hide:false,
  }));
  t.mock.method(replicas.pool,"publish",([url]:string[],item:Event)=>{
    const route=routes[replicas.relays.indexOf(url)];
    route.writes.push(item);
    route.stored.set(item.id,item);
    return [route.loseAck(item)?Promise.reject(new Error("publish timed out")):Promise.resolve("")];
  });
  t.mock.method(replicas.pool,"ensureRelay",async(url:string)=>{
    const route=routes[replicas.relays.indexOf(url)];
    route.reads++;
    if(route.disconnect)throw new Error("disconnected");
    return {subscribe:(_filters:unknown,handlers:{onevent:(event:Event)=>void;oneose:()=>void})=>{
      if(!route.hide)for(const item of route.stored.values())handlers.onevent(item);
      handlers.oneose();
      return {close(){}};
    }};
  });
  const checkpoint=(retry=true)=>replicas.checkpoint(event,parts,retry?{retryUnavailable:abort.signal}:undefined);
  return {key,replicas,event,parts,checkpoint,abort,healthy:routes[0],other:routes[1]};
}

test("payout approval checkpoints the exact trade context already saved by the observer",async t=>{
  const {key,replicas,healthy,other}=checkpointFixture(t);
  const account=crypto.randomUUID(),entity="trade-context:fixture",session={replicas,current:()=>{}};
  const context=(revision:string)=>({kind:"trade-context",trade:{id:"fixture",revision}});
  // Both writers read the empty slot before either encrypts the snapshot.
  const retained={record:undefined};
  const save=(revision:string)=>queueRecovery(account,key,entity,context(revision),false,session.current,retained);
  const changes:string[]=[];
  t.after(watchRecoveryRecords(account,row=>changes.push(row.event.id)));
  const observed=await save("1");
  const approved=await save("1");
  assert.equal(approved.event.id,observed.event.id);
  assert.deepEqual(changes,[observed.event.id]);
  await assert.rejects(save("2"),/changed before commit/);
  await checkpointRecovery(account,approved,session);
  for(const route of [healthy,other])assert.ok(route.stored.has(observed.event.id));
  assert.equal((await save("1")).pending,0);
  assert.equal((await recoveryRecord(account,entity))?.pending,0);
});

test("a concurrent repeat checkpoint cannot reinstall a cleared trade context over its pending successor",async t=>{
  const {key,replicas}=checkpointFixture(t);
  const account=crypto.randomUUID(),entity="trade-context:fixture",session={replicas,current:()=>{}};
  const save=(revision:string)=>queueRecovery(account,key,entity,{kind:"trade-context",trade:{id:"fixture",revision}});
  const first=await save("1");
  await checkpointRecovery(account,first,session);
  const changes:string[]=[];
  t.after(watchRecoveryRecords(account,row=>changes.push(row.event.id)));
  // Queue the replacement's read first. A split acknowledgement would read
  // the old event here and unconditionally write it back after the new one.
  const [replacement,repeat]=await Promise.allSettled([save("2"),checkpointRecovery(account,first,session)]);
  if(replacement.status==="rejected")throw replacement.reason;
  if(repeat.status==="rejected")assert.match(repeat.reason.message,/changed during acknowledgement/);
  const head=await recoveryRecord(account,entity);
  assert.equal(head?.event.id,replacement.value.event.id);
  assert.equal(head?.pending,1);
  assert.deepEqual(changes,[replacement.value.event.id]);
  await assert.rejects(checkpointRecovery(account,first,session),/changed during acknowledgement/);
  assert.deepEqual(await recoveryRecord(account,entity),head);
});

test("a strict checkpoint needs fresh readback from all routes and preserves concurrent local metadata",async t=>{
  const {key,replicas,healthy,other}=checkpointFixture(t);
  const account=crypto.randomUUID(),entity="trade:fixture",session={replicas,current:()=>{}};
  const saved=await queueRecovery(account,key,entity,{kind:"trade",fixture:"saved"},true);
  const [first]=replicas.relays;
  await retainRecoveryReplica(account,entity,saved.event.id,[first],replicas.relays);
  await saveDispatch(account,entity,saved.event.id,{state:"attempted"});
  const pending=await recoveryRecord(account,entity);
  let changes=0;
  t.after(watchRecoveryRecords(account,()=>changes++));
  other.hide=true;
  await assert.rejects(checkpointRecovery(account,saved,session),RecoveryFailure);
  assert.deepEqual(await recoveryRecord(account,entity),pending);
  assert.equal(changes,0);
  other.hide=false;
  t.mock.timers.tick(1200); // The failed read put this relay in cooldown.
  await checkpointRecovery(account,saved,session);
  assert.deepEqual(await recoveryRecord(account,entity),{...pending,pending:0});
  other.hide=true;
  await assert.rejects(checkpointRecovery(account,saved,session),RecoveryFailure);
  assert.deepEqual([healthy.reads,other.reads],[3,3]);
  assert.equal(changes,1);
});

test("session loss during the durable read aborts the checkpoint and preserves the original error",async t=>{
  const {key,replicas}=checkpointFixture(t);
  const account=crypto.randomUUID(),saved=await queueRecovery(account,key,"exit:fixture",{kind:"exit"});
  const lost=new Error("Wallet session changed.");
  let active=true,changes=0;
  const current=()=>{if(!active)throw lost;};
  t.after(watchRecoveryRecords(account,()=>changes++));
  const get=IDBObjectStore.prototype.get;
  const read=t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,...args:Parameters<typeof get>){
    const request=get.apply(this,args);
    if(this.name==="records")active=false;
    return request;
  });
  await assert.rejects(checkpointRecovery(account,saved,{replicas,current}),error=>error===lost);
  read.mock.restore();
  assert.equal(changes,0);
  assert.equal((await recoveryRecord(account,saved.entity))?.pending,1);
  active=true;
  t.after(watchRecoveryRecords(account,()=>{active=false;}));
  await assert.rejects(checkpointRecovery(account,saved,{replicas,current}),error=>error===lost);
  assert.equal(changes,1,"a completed backup survives session loss, but cannot authorize handoff");
  assert.equal((await recoveryRecord(account,saved.entity))?.pending,0);
});

test("a checkpoint still wakes when the retry deadline passes during queue admission",async t=>{
  t.mock.method(Math,"random",()=>0);
  const {checkpoint,healthy,other}=checkpointFixture(t);
  other.disconnect=true;
  const pending=checkpoint();
  await settle();
  assert.equal(other.reads,1);
  other.disconnect=false;

  // Wake one millisecond early. The deadline passes before the queue re-arms
  // its timer, with no other requests left to wake it.
  const deadline=Date.now()+1000;
  t.mock.method(Date,"now",()=>deadline-1,{times:1});
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(other.reads,1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(other.reads,2);
  await pending;
  assert.equal(healthy.reads,1);
  assert.equal(other.writes.length,1);
});

test("fee review retries only the unacknowledged part after the relay cooldown",async t=>{
  const {event,parts,checkpoint,healthy,other}=checkpointFixture(t,40000);
  assert.ok(parts.length>1);
  other.loseAck=item=>item.id===parts[0].id;
  const pending=checkpoint();
  await settle();
  assert.equal(healthy.reads,1);
  assert.equal(other.reads,0);
  assert.equal(other.stored.has(event.id),false,"manifest must wait for every part");
  other.loseAck=()=>false;
  t.mock.timers.tick(999);
  await settle();
  assert.equal(other.writes.filter(item=>item.id===parts[0].id).length,1);
  t.mock.timers.tick(201);
  await pending;
  assert.equal(healthy.writes.length,parts.length+1);
  assert.equal(healthy.reads,1);
  assert.equal(other.writes.length,parts.length+2);
  assert.deepEqual(other.writes.filter(item=>item.id===parts[0].id),[parts[0],parts[0]]);
  assert.deepEqual(other.writes.at(-1),event);
  assert.equal(other.reads,1);
});

test("queued parts yield after a failed write so the first cooldown admits the retry",async t=>{
  const {parts,checkpoint,healthy,other}=checkpointFixture(t,110000);
  assert.ok(parts.length>4);
  other.loseAck=()=>true;
  const failure=assert.rejects(checkpoint(),RecoveryFailure);
  await settle();
  assert.equal(healthy.reads,1);
  assert.equal(other.writes.filter(item=>item===parts[0]).length,1);
  t.mock.timers.tick(1200);
  await settle();
  assert.equal(other.writes.filter(item=>item===parts[0]).length,2);
  const attempts=other.writes.length;
  t.mock.timers.tick(2400);
  await failure;
  assert.equal(other.writes.length,attempts);
  assert.equal(other.reads,0);
});

test("an unavailable read retries once without resending acknowledged bytes",async t=>{
  const {checkpoint,healthy,other}=checkpointFixture(t);
  other.disconnect=true;
  const pending=checkpoint();
  await settle();
  other.disconnect=false;
  t.mock.timers.tick(1200);
  await pending;
  assert.deepEqual([healthy.writes.length,healthy.reads,other.writes.length,other.reads],[1,1,1,2]);
});

test("a second lost ACK still fails fee review even if both replicas stored the event",async t=>{
  const {event,checkpoint,other}=checkpointFixture(t);
  other.loseAck=()=>true;
  const failure=assert.rejects(checkpoint(),(error:unknown)=>error instanceof RecoveryFailure&&error.issue.kind==="unavailable");
  await settle();
  t.mock.timers.tick(1200);
  await failure;
  assert.deepEqual(other.writes,[event,event]);
  assert.equal(other.reads,0);
});

test("incomplete readback fails immediately without retry",async t=>{
  const {checkpoint,other}=checkpointFixture(t);
  other.hide=true;
  await assert.rejects(checkpoint(),(error:unknown)=>error instanceof RecoveryFailure&&error.issue.kind==="incomplete");
  assert.equal(other.reads,1);
  assert.equal(other.writes.length,1);
});

test("ordinary checkpoints still fail on the first missing ACK",async t=>{
  const {checkpoint,other}=checkpointFixture(t);
  other.loseAck=()=>true;
  await assert.rejects(checkpoint(false),RecoveryFailure);
  assert.equal(other.writes.length,1);
});

test("aborting a review during backoff prevents a queued retry from publishing",async t=>{
  const {checkpoint,abort,other}=checkpointFixture(t);
  other.loseAck=()=>true;
  const failure=assert.rejects(checkpoint(),{name:"AbortError"});
  await settle();
  abort.abort();
  t.mock.timers.tick(1200);
  await failure;
  assert.equal(other.writes.length,1);
});

test("checkpoint readback rejects distinct records beyond its limit",async t=>{
  const {event,other,checkpoint}=checkpointFixture(t);
  other.stored.set("other",{...event,id:"ab".repeat(32)});
  await assert.rejects(checkpoint(false),/exceeded the read limit/);
});
