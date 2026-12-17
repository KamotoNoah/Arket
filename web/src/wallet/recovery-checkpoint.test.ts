import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {test, type TestContext} from "node:test";
import {setImmediate as settle} from "node:timers/promises";
import {SimplePool} from "nostr-tools/pool";
import {generateSecretKey, type Event} from "nostr-tools/pure";
import {NETWORK} from "../protocol";
import {onionRelayRoundTrip} from "../relay-route";
import {RecoveryReplicas, recoveryBundle} from "./recovery";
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
  return {event,parts,checkpoint,abort,healthy:routes[0],other:routes[1]};
}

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

test("Android WSS onion backups get the onion dial, ACK and read budgets without enabling plain WS",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:10000});
  const onion="wss://"+"b".repeat(56)+".onion/relay",direct="wss://direct.invalid/relay";
  const key=generateSecretKey();
  const replicas=new RecoveryReplicas([onion,direct],key);
  const onionOnly=new RecoveryReplicas([onion,onion.replace("bbbb","cccc")],key);
  t.after(()=>{replicas.close();onionOnly.close();key.fill(0);});
  const opened=new Map<string,{connectionTimeout?:number;publishTimeout:number}>();
  t.mock.method(SimplePool.prototype,"ensureRelay",async(url:string,options?:{connectionTimeout?:number})=>{
    const relay={connectionTimeout:options?.connectionTimeout,publishTimeout:4400,
      subscribe:(_filters:unknown,handlers:{oneose:()=>void})=>{
        const delayed=setTimeout(handlers.oneose,6000);
        return {close:()=>clearTimeout(delayed)};
      }};
    opened.set(url,relay);
    return relay;
  });
  await assert.rejects(replicas.pool.ensureRelay(onion.replace("wss:","ws:")),/requires Tor mode/);
  assert.equal(opened.size,0);
  const slow=onionOnly.readHead("fixture");
  const normal=assert.rejects(replicas.readHead("fixture"),RecoveryFailure);
  await settle();
  assert.equal(opened.get(onion)?.connectionTimeout,20000);
  assert.equal(opened.get(onion)?.publishTimeout,onionRelayRoundTrip);
  assert.equal(opened.get(direct)?.connectionTimeout,6000);
  assert.equal(opened.get(direct)?.publishTimeout,4400);
  t.mock.timers.tick(6000);
  await normal;
  assert.equal(await slow,undefined);
});
