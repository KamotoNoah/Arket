import {RECOVERY_TAG} from "./recovery";
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import {randomBytes} from "node:crypto";
import {setTimeout as latency} from "node:timers/promises";
import {gzipSync} from "fflate";
import {encrypt,getConversationKey} from "nostr-tools/nip44";
import {finalizeEvent} from "nostr-tools/pure";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { relayFixture } from "../../test/relay-fixture";
import { RecoveryReplicas, recoveryEvent, recoveryBundle,decodeRecovery,recoveryHeads,MAX_RECOVERY_EVENT_BYTES,retryDelay, type RecoveryRecord } from "./recovery";
import {observeRecoveryChecks,type RecoveryCheck} from "./timings";
import { RecoveryOutbox } from "./recovery-outbox";
import { queueRecovery, recoveryRecord,saveRecovery,recoveryDigest,saveBitcoinStatus,pendingReplication } from "./recovery-store";

const base: RecoveryRecord = { domain: "arket.recovery.v2", network: "mutinynet",
  entity: "identity", revision: 1, parent: null, payload: { profile: "fixture" } };
const deferred = () => {
  let resolve!: () => void;
  return { promise: new Promise<void>(r => { resolve = r; }), resolve: () => resolve() };
};

test("bounded outbox admission reaches beyond four unresolved heads without discarding exact records",async()=>{
 const account=crypto.randomUUID(),key=generateSecretKey(),relays=["ws://127.0.0.1:1/","ws://127.0.0.1:2/"],attempted=new Set<string>();
 const records=await Promise.all(Array.from({length:7},(_,i)=>queueRecovery(account,key,`fixture:fair-${i}`,{kind:"exit",fixture:i},true)));
 const replicas={relays,retryReady:true,replicate:async(event:typeof records[number]["event"])=>{
  attempted.add(event.id);return event.id===records[6].event.id?relays:[];
 }} as unknown as RecoveryReplicas;
 const outbox=new RecoveryOutbox(account,replicas);
 try{
  assert.equal((await pendingReplication(account)).length,4);
  assert.deepEqual((await pendingReplication(account,"fixture:fair-3")).map(row=>row.entity),["fixture:fair-4","fixture:fair-5","fixture:fair-6"]);
  for(let i=0;i<7;i++)await outbox.flush();
  assert.ok(attempted.has(records[6].event.id));
  for(let i=0;i<6;i++){const saved=await recoveryRecord(account,records[i].entity);assert.equal(saved?.pending,1);assert.equal(JSON.stringify(saved?.event),JSON.stringify(records[i].event));}
  assert.equal((await recoveryRecord(account,records[6].entity))?.pending,0);
 }finally{outbox.close();key.fill(0);}
});

test("a route-specific outbox traverses foreign pages then stops without periodic scans",async()=>{
 const account=crypto.randomUUID(),key=generateSecretKey(),relays=["ws://127.0.0.1:1/","ws://127.0.0.1:2/"];
 await Promise.all(Array.from({length:9},(_,i)=>queueRecovery(account,key,`fixture:route-${i}`,{kind:"exit",fixture:i},true)));
 let preparations=0,publications=0,done!:()=>void;const completed=new Promise<void>(resolve=>{done=resolve;});
 const replicas={relays,retryReady:true,replicate:async()=>{publications++;return relays;}} as unknown as RecoveryReplicas;
 const outbox=new RecoveryOutbox(account,replicas,done,async()=>{preparations++;},row=>row.entity==="fixture:route-8");
 try{
  outbox.wake();await Promise.race([completed,new Promise((_,reject)=>setTimeout(()=>reject(new Error("route traversal stalled")),1000))]);
  assert.equal(publications,1);assert.equal((await recoveryRecord(account,"fixture:route-8"))?.pending,0);
  await latency(50);const reads=preparations;await latency(50);assert.equal(preparations,reads,"completed foreign traversal has no poller");
 }finally{outbox.close();key.fill(0);}
});

test("SDK swap outbox admission preserves saved ciphertext and rejects stale preparation",async()=>{
  const account=crypto.randomUUID(),key=generateSecretKey(),id="bc".repeat(32);
  const entity=`rfq:${id}`,payload={id,family:"rfq",rfqId:"aa".repeat(32),kind:"lightning_send",state:"pending"};
  const bundle=recoveryBundle(key,{...base,entity,payload});
  await saveRecovery(account,{entity,...bundle,digest:recoveryDigest(payload),pending:1});
  assert.equal((await pendingReplication(account)).length,0);
  const admitted=await queueRecovery(account,key,entity,payload);
  assert.equal(admitted.event.id,bundle.event.id);
  assert.equal((await pendingReplication(account))[0].event.id,bundle.event.id);
  assert.equal((await recoveryRecord(account,entity))?.background,1);
  await assert.rejects(queueRecovery(account,key,"rfq:"+"cc".repeat(32),{...payload,id:"cc".repeat(32)},false,
    ()=>{throw new Error("Wallet session changed.");}),/session changed/);
  assert.equal(await recoveryRecord(account,"rfq:"+"cc".repeat(32)),undefined);
  key.fill(0);
});

test("chunk publication profile keeps exact bundles and bounded work under asymmetric acknowledgements",async t=>{
  const a=await relayFixture(),b=await relayFixture(),client=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
  try{
    const bundle=recoveryBundle(key,{...base,entity:"exit:profile",payload:{graph:randomBytes(300000).toString("hex")}}),parts=bundle.parts!;
    assert.ok(parts.length>=12);
    const publish=client.pool.publish.bind(client.pool),indices=new Map(parts.map((part,i)=>[part.id,i]));
    let active=0,maxActive=0;const completed=[0,0],started=performance.now();
    t.mock.method(client.pool,"publish",(...[relays,event,options]:Parameters<typeof publish>)=>{
      const index=indices.get(event.id),relay=relays[0]===client.relays[0]?0:1;
      active++;maxActive=Math.max(maxActive,active);
      return [latency(index!==undefined&&relay===0&&index%4===0?120:15).then(()=>publish(relays,event,options)[0])
        .finally(()=>{active--;completed[relay]=performance.now()-started;})];
    });
    await client.checkpoint(bundle.event,parts);
    for(const relay of [a,b]){
      assert.equal(relay.writes.length,parts.length+1);assert.equal(relay.reads.length,1);
      for(const event of [bundle.event,...parts])assert.equal(JSON.stringify(relay.records.get(event.id)),JSON.stringify(event));
    }
    assert.ok(maxActive<=4);
    t.diagnostic(JSON.stringify({fixture:"asymmetric chunk acknowledgements",parts:parts.length,waitMs:+(performance.now()-started).toFixed(2),
      lastAckMs:completed.map(ms=>+ms.toFixed(2)),maxActive,publications:2*(parts.length+1),completeReadbacks:2,
      backupBytes:2*[bundle.event,...parts].reduce((sum,event)=>sum+Buffer.byteLength(JSON.stringify(event)),0),liveNetwork:false}));
  }finally{client.close();key.fill(0);await a.close();await b.close();}
});

test("backup diagnostics distinguish acknowledged parts from incomplete exact readback",async()=>{
  const a=await relayFixture(),b=await relayFixture(),client=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
  const checks=new Map<string,RecoveryCheck[]>();
  const stop=observeRecoveryChecks((relay,check)=>{
    const values=checks.get(relay)??[];values.push(check);checks.set(relay,values);
  });
  try{
    const bundle=recoveryBundle(key,{...base,payload:{graph:randomBytes(60000).toString("hex")}}),parts=bundle.parts!;
    assert.ok(parts.length>1);
    const expected=parts.length+1;
    b.beforeRead=async filter=>{if(filter.ids?.includes(bundle.event.id))b.records.delete(parts[0].id);};
    assert.deepEqual(await client.replicate(bundle.event,[],parts),[client.relays[0]]);
    const healthy=checks.get(client.relays[0])!,missing=checks.get(client.relays[1])!;
    assert.equal(healthy.filter(check=>check.outcome==="acknowledged").length,expected);
    assert.equal(missing.filter(check=>check.outcome==="acknowledged").length,expected);
    assert.deepEqual(healthy.at(-1),{outcome:"verified",expected,returned:expected});
    assert.deepEqual(missing.at(-1),{outcome:"incomplete",expected,returned:expected-1});
  }finally{stop();client.close();key.fill(0);await a.close();await b.close();}
});

test("a late write acknowledgement recovers a complete copy without retransmission",async()=>{
  const a=await relayFixture(),b=await relayFixture(),client=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
  const entered=deferred(),release=deferred(),checks:RecoveryCheck[]=[];
  const stop=observeRecoveryChecks((relay,check)=>{if(relay===client.relays[1])checks.push(check);});
  try{
    const record=recoveryEvent(key,base);
    b.beforeMessage=async message=>{
      if(message[0]==="EVENT"&&(message[1] as {id:string}).id===record.id){entered.resolve();await release.promise;}
    };
    const copying=client.replicate(record,[]);
    await entered.promise;
    const retained=await copying;
    assert.deepEqual(retained,[client.relays[0]]);
    assert.equal(checks.length,1);
    assert.equal(checks[0].outcome,"write-timeout");
    assert.equal(b.reads.length,0);
    release.resolve();
    await until(b,()=>b.records.has(record.id));
    assert.equal(checks.length,1,"a reply after the client deadline cannot acknowledge the attempt");

    assert.deepEqual(await client.replicate(record,retained),retained,"readback respects the route cooldown");
    await latency(1250);
    assert.deepEqual(await client.replicate(record,retained),client.relays);
    assert.deepEqual(b.writes,[record.id],"verified original bytes need no replacement write");
    assert.deepEqual(b.reads.map(filter=>filter.ids),[[record.id]]);
    assert.deepEqual(checks.at(-1),{outcome:"verified",expected:1,returned:1});
  }finally{stop();release.resolve();client.close();key.fill(0);await a.close();await b.close();}
});

test("the outbox resends only absent parts after a write times out without storage",async()=>{
  const relays=await Promise.all([relayFixture(),relayFixture(),relayFixture()]);
  const [a,b,c]=relays,client=new RecoveryReplicas(relays.map(relay=>relay.url));
  const account=crypto.randomUUID(),key=generateSecretKey(),completed=deferred();
  const entity=`exit:${"ab".repeat(32)}:0`;
  const outbox=new RecoveryOutbox(account,client,records=>{if(records.length)completed.resolve();});
  try{
    const saved=await queueRecovery(account,key,entity,{kind:"exit",graph:randomBytes(80000).toString("hex")});
    const parts=saved.parts!,absent=parts.at(-1)!;
    assert.ok(parts.length>1);
    const expected=[saved.event.id,...parts.map(part=>part.id)];
    c.beforeMessage=async message=>{
      if(message[0]==="EVENT"&&(message[1] as {id:string}).id===absent.id)return false;
    };
    await outbox.flush();
    const partial=await recoveryRecord(account,entity);
    assert.equal(partial?.pending,1);
    assert.deepEqual(new Set(partial?.replicated),new Set(client.relays.slice(0,2)));
    assert.equal(c.records.has(absent.id),false);
    assert.equal(c.records.has(saved.event.id),false);
    assert.equal(c.reads.length,0);
    c.beforeMessage=undefined;
    await Promise.race([completed.promise,latency(9000,undefined,{ref:false}).then(()=>{throw Error("The saved bundle did not finish retrying.");})]);
    const complete=await recoveryRecord(account,entity);
    assert.equal(complete?.pending,0);
    assert.deepEqual(new Set(complete?.replicated),new Set(client.relays));
    assert.deepEqual(c.reads.map(filter=>filter.ids),[expected,expected]);
    assert.deepEqual(c.writes,[...parts.map(part=>part.id),saved.event.id]);
    for(const relay of [a,b])assert.equal(relay.writes.length,expected.length);
    for(const event of [saved.event,...parts])assert.deepEqual(c.records.get(event.id),event);
  }finally{outbox.close();client.close();key.fill(0);await Promise.all(relays.map(relay=>relay.close()));}
});

test("a held part acknowledgement does not idle the publication window or block the other replica",async t=>{
  const a=await relayFixture(),b=await relayFixture(),client=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),hold=deferred();
  try{
    const bundle=recoveryBundle(key,{...base,payload:{graph:randomBytes(150000).toString("hex")}}),parts=bundle.parts!,publish=client.pool.publish.bind(client.pool);
    assert.ok(parts.length>4);let settled=false;
    t.mock.method(client.pool,"publish",(...[relays,event,options]:Parameters<typeof publish>)=>relays[0]===client.relays[0]&&event.id===parts[0].id
      ?[hold.promise.then(()=>publish(relays,event,options)[0])]:publish(relays,event,options));
    const checkpoint=client.checkpoint(bundle.event,parts).then(()=>{settled=true;});
    await until(a,()=>a.writes.includes(parts[4].id));
    await until(b,()=>b.reads.some(filter=>filter.ids?.includes(bundle.event.id)));
    assert.equal(settled,false);assert.equal(a.writes.includes(bundle.event.id),false);
    hold.resolve();await checkpoint;
    for(const relay of [a,b])assert.equal(relay.writes.length,parts.length+1);
  }finally{hold.resolve();client.close();key.fill(0);await a.close();await b.close();}
});

test("one stalled relay cannot occupy every slot while the other completes its exact bundle",async t=>{
  const a=await relayFixture(),b=await relayFixture(),client=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),hold=deferred();
  let checkpoint:Promise<void>|undefined;
  try{
    const bundle=recoveryBundle(key,{...base,payload:{graph:randomBytes(150000).toString("hex")}}),parts=bundle.parts!,publish=client.pool.publish.bind(client.pool);
    assert.ok(parts.length>4);let held=0,settled=false;
    t.mock.method(client.pool,"publish",(...[relays,event,options]:Parameters<typeof publish>)=>{
      if(relays[0]!==client.relays[0])return publish(relays,event,options);
      held++;return [hold.promise.then(()=>publish(relays,event,options)[0])];
    });
    const started=performance.now();
    checkpoint=client.checkpoint(bundle.event,parts).then(()=>{settled=true;});
    await until(b,()=>b.reads.some(filter=>filter.ids?.includes(bundle.event.id)));
    assert.equal(settled,false);assert.equal(a.writes.length,0);
    assert.ok(held<=3,"the stalled relay consumed every global slot");
    for(const event of [bundle.event,...parts])assert.deepEqual(b.records.get(event.id),event);
    t.diagnostic(JSON.stringify({fixture:"healthy replica while all peer acknowledgements stall",healthyReadbackMs:+(performance.now()-started).toFixed(2),
      blockedPublications:held,healthyPublications:b.writes.length,effectPermitted:false,liveNetwork:false}));
    hold.resolve();await checkpoint;
    for(const relay of [a,b])assert.equal(relay.writes.length,parts.length+1);
  }finally{hold.resolve();await checkpoint?.catch(()=>{});client.close();key.fill(0);await a.close();await b.close();}
});

test("a sustained financial queue admits bounded background work without sacrificing financial capacity",async()=>{
  const client=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"]),hold=deferred(),order:string[]=[];
  const scheduler=client as unknown as {schedule<T>(relay:string,action:()=>Promise<T>,critical?:boolean):{result:Promise<T>}};
  const pending:Promise<unknown>[]=[];let active=0,maxActive=0;
  try{
    for(let i=0;i<4;i++)pending.push(scheduler.schedule(client.relays[i%2],async()=>{active++;maxActive=Math.max(maxActive,active);await hold.promise;active--;},true).result);
    pending.push(scheduler.schedule(client.relays[0],async()=>{order.push("recovery");},false).result);
    for(let i=0;i<36;i++)pending.push(scheduler.schedule(client.relays[i%2],async()=>{active++;maxActive=Math.max(maxActive,active);order.push("financial");active--;},true).result);
    await Promise.resolve();hold.resolve();await Promise.all(pending);
    assert.ok(order.indexOf("recovery")<=8,"foreground work permanently starved recovery");
    assert.ok(maxActive<=4);assert.equal(order.filter(value=>value==="financial").length,36);
  }finally{hold.resolve();client.close();}
});

test("local Bitcoin display observations survive an audit without changing dispatch or signed bytes",async()=>{
  const account=crypto.randomUUID(),key=generateSecretKey(),entity="financial:"+"01".repeat(32)+":boarding";
  const saved=await queueRecovery(account,key,entity,{stage:"boarding",fixture:true},true);
  const status={txid:"02".repeat(32),confirmed:true,checkedAt:2};
  await saveBitcoinStatus(account,entity,saved.event.id,status);
  await saveRecovery(account,{...saved,pending:0,dispatch:undefined});
  await saveBitcoinStatus(account,entity,saved.event.id,{...status,confirmed:false,checkedAt:1});
  const restored=await recoveryRecord(account,entity);
  assert.ok(JSON.stringify(restored?.event)===JSON.stringify(saved.event));assert.deepEqual(restored?.bitcoinStatus,status);assert.equal(restored?.dispatch?.state,"prepared");
  assert.equal(decodeRecovery(key,restored!.event).payload.bitcoinStatus,undefined);
  await assert.rejects(saveBitcoinStatus(account,entity,"wrong event",status));
  key.fill(0);
});

test("new multi-output bundles store shared ancestors once and restore exact original packages; pending events remain immutable",async t=>{
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),account=crypto.randomUUID();
  try{
    a.maxEventBytes=b.maxEventBytes=MAX_RECOVERY_EVENT_BYTES;
    const raw=randomBytes(100000).toString("hex"),root=randomBytes(40000).toString("hex");
    const pkg={version:1,network:"mutinynet",sweepAddress:"fixture",feeRate:1,createdAt:1,vtxos:[],
      steps:[{kind:"bump",parentTxid:"fixture",parentHex:raw,forVtxos:[]}],totals:{txCount:1,totalFeeSats:0,fundingRequiredSats:0,recoveredSats:0}};
    const record={...base,entity:"financial:fixture:finalize",payload:{stage:"finalize",exits:Array.from({length:3},(_,vout)=>({
      outpoint:`fixture:${vout}`,package:JSON.stringify({...pkg,vtxos:[{outpoint:`fixture:${vout}`}]}),roots:{fixture:root}}))}};
    const compressed=gzipSync(new TextEncoder().encode(JSON.stringify(record))),pubkey=getPublicKey(key);
    const original=finalizeEvent({kind:78,created_at:1,tags:[["d",RECOVERY_TAG]],content:encrypt("gzip:"+Buffer.from(compressed).toString("base64"),getConversationKey(key,pubkey))},key);
    // Synchronous fixture work only: process CPU and sampled heap are not
    // browser/live latency or peak memory, and heap deltas can include GC.
    const heapBefore=process.memoryUsage().heapUsed,cpuBefore=process.cpuUsage(),encodeStart=performance.now();
    const bundle=recoveryBundle(key,record),encodeMs=performance.now()-encodeStart,encodeCPU=process.cpuUsage(cpuBefore);
    const heapAfterEncode=process.memoryUsage().heapUsed,decodeCPUStart=process.cpuUsage(),decodeStart=performance.now();
    assert.deepEqual(decodeRecovery(key,bundle.event,bundle.parts),record);
    const decodeMs=performance.now()-decodeStart,decodeCPU=process.cpuUsage(decodeCPUStart),heapAfterDecode=process.memoryUsage().heapUsed;
    const wire=[bundle.event,...bundle.parts??[]].reduce((n,event)=>n+Buffer.byteLength(JSON.stringify(event)),0);
    assert.ok(wire<Buffer.byteLength(JSON.stringify(original))*0.65);
    await replicas.checkpoint(bundle.event,bundle.parts);
    assert.equal(a.reads.filter(read=>read.ids).length,1);assert.equal(b.reads.filter(read=>read.ids).length,1);
    assert.deepEqual((await replicas.restore(key)).get(record.entity)?.record,record);
    await saveRecovery(account,{entity:record.entity,event:original,digest:recoveryDigest(record.payload),pending:1,dispatch:{state:"prepared"}});
    assert.equal((await queueRecovery(account,key,record.entity,record.payload,true)).event.id,original.id);
    assert.deepEqual(decodeRecovery(key,original),record);
    t.diagnostic(JSON.stringify({fixture:"self-contained shared ancestors",outputs:3,parts:bundle.parts?.length??0,
      previousEventBytes:Buffer.byteLength(JSON.stringify(original)),newBundleBytes:wire,
      encodeMs:+encodeMs.toFixed(2),encodeCPUMs:+((encodeCPU.user+encodeCPU.system)/1000).toFixed(2),
      decodeMs:+decodeMs.toFixed(2),decodeCPUMs:+((decodeCPU.user+decodeCPU.system)/1000).toFixed(2),
      heapBefore,heapAfterEncode,heapAfterDecode,peakMemoryMeasured:false,
      extraDependencyFetches:0,exactOriginalPayload:true,liveNetwork:false}));
  }finally{replicas.close();await a.close();await b.close();key.fill(0);}
});

test("bounded storage authenticates ordered parts, preserves existing pending events and exact retry bytes",async()=>{
  const key=generateSecretKey(),account=crypto.randomUUID();
  const record={...base,entity:"exit:large",payload:{kind:"exit",graph:randomBytes(300000).toString("hex")}};
  const bundle=recoveryBundle(key,record),events=[bundle.event,...bundle.parts!];
  assert.ok(bundle.parts!.length>1);
  assert.ok(events.every(event=>event.tags.every(([tag])=>tag!=="-")), "every replica receives portable signed bytes");
  assert.ok(events.every(event=>Buffer.byteLength(JSON.stringify(event))<MAX_RECOVERY_EVENT_BYTES));
  assert.deepEqual(decodeRecovery(key,bundle.event,bundle.parts),record);
  assert.deepEqual(recoveryHeads(key,events).get(record.entity)?.record,record);
  assert.throws(()=>decodeRecovery(key,bundle.event,bundle.parts!.slice(1)),/incomplete/);
  assert.throws(()=>decodeRecovery(key,bundle.event,[{...bundle.parts![0],content:"damaged"},...bundle.parts!.slice(1)]),/signature/);
  const foreign=recoveryBundle(generateSecretKey(),record);
  assert.throws(()=>decodeRecovery(key,bundle.event,foreign.parts),/incomplete/);
  const first=await queueRecovery(account,key,record.entity,record.payload,true);
  const exact=JSON.stringify(first);
  assert.equal(JSON.stringify(await queueRecovery(account,key,record.entity,record.payload,true)),exact);
  // Installing a new encoder must NEVER replace an existing oversized event.
  const original=recoveryEvent(key,{...record,entity:"exit:pending"});
  await saveRecovery(account,{entity:"exit:pending",event:original,digest:recoveryDigest(record.payload),pending:1,dispatch:{state:"prepared"}});
  const pending=await queueRecovery(account,key,"exit:pending",record.payload,true);
  assert.equal(JSON.stringify(pending.event),JSON.stringify(original));assert.equal(pending.parts,undefined);
  key.fill(0);
});

test("chunk barriers require each complete replica, survive interruption/audit and publish nothing for unchanged records",async t=>{
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
  const key=generateSecretKey(),account=crypto.randomUUID();
  a.maxEventBytes=b.maxEventBytes=MAX_RECOVERY_EVENT_BYTES;
  try{
    const saved=await queueRecovery(account,key,"exit:large",{kind:"exit",graph:randomBytes(300000).toString("hex")},true);
    const events=[saved.event,...saved.parts!];
    b.rejectWrites=true;
    await assert.rejects(replicas.checkpoint(saved.event,saved.parts));
    assert.equal((await recoveryRecord(account,saved.entity))?.dispatch?.state,"prepared");
    b.rejectWrites=false;
    // A server-side terminate is asynchronous at the client. Resume after its
    // actual close notification; racing that notification correctly fails the
    // checkpoint instead of certifying availability from a closing socket.
    const connection=await replicas.pool.ensureRelay(b.url),onclose=connection.onclose;
    await new Promise<void>(resolve=>{connection.onclose=()=>{onclose?.();resolve();};b.disconnect();});
    const started=performance.now();
    await Promise.all([replicas.checkpoint(saved.event,saved.parts),replicas.checkpoint(saved.event,saved.parts)]);
    const wait=performance.now()-started;
    const publications=a.writes.length+b.writes.length,reads=a.reads.length+b.reads.length;
    // Every part/root still needs ACKs. Only the final complete read is needed:
    // one healthy replica on failure, then both replicas on the exact retry.
    assert.equal(publications,events.length*3+Math.min(4,saved.parts!.length));
    assert.equal(reads,3);
    for(const relay of [a,b])for(const read of relay.reads)
      assert.deepEqual(new Set(read.ids),new Set(events.map(event=>event.id)));
    for(const relay of [a,b])for(const event of events)assert.equal(JSON.stringify(relay.records.get(event.id)),JSON.stringify(event));
    const heads=await replicas.restore(key,events);
    const restored=heads.get(saved.entity)!;
    await saveRecovery(account,{...saved,event:restored.event,parts:restored.parts,pending:0,dispatch:undefined});
    // Audit acknowledges storage only; a proven-unsent operation stays unsent.
    assert.equal((await recoveryRecord(account,saved.entity))?.dispatch?.state,"prepared");
    const retry=await queueRecovery(account,key,saved.entity,decodeRecovery(key,saved.event,saved.parts).payload,true);
    assert.ok(JSON.stringify([retry.event,...retry.parts!])===JSON.stringify(events),"audit/retry must preserve every signed byte");
    assert.equal(retry.digest,saved.digest);assert.equal(retry.pending,0);
    await replicas.restore(key);
    assert.equal(a.writes.length+b.writes.length,publications);
    b.disconnectOnRead=true;
    assert.equal((await replicas.read(key)).get(saved.entity)?.event.id,saved.event.id);
    t.diagnostic(JSON.stringify({fixture:"bounded authenticated recovery chunks",parts:saved.parts!.length,
      maxEventBytes:Math.max(...events.map(event=>Buffer.byteLength(JSON.stringify(event)))),publications,readRequests:reads,
      retryBarrierWaitMs:+wait.toFixed(2),unchangedPublications:0,connections:a.connections+b.connections}));
  }finally{replicas.close();await a.close();await b.close();key.fill(0);}
});

test("root acknowledgement cannot hide an evicted part; interrupted history repair retains exact bundles",async()=>{
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
  try{
    const bundle=recoveryBundle(key,{...base,entity:"exit:large",payload:{kind:"exit",graph:randomBytes(100000).toString("hex")}});
    const events=[bundle.event,...bundle.parts!],lost=bundle.parts![0];
    a.beforeRead=async filter=>{if(filter.ids?.includes(bundle.event.id))a.records.delete(lost.id);};
    await assert.rejects(replicas.checkpoint(bundle.event,bundle.parts),/exact readback/);
    assert.ok(a.records.has(bundle.event.id));assert.ok(!a.records.has(lost.id));
    a.beforeRead=undefined;b.records.delete(lost.id);
    const before=a.writes.length+b.writes.length;
    await assert.rejects(replicas.restore(key),/parts are incomplete/);
    assert.equal(a.writes.length+b.writes.length,before);
    await replicas.restore(key,events);
    for(const relay of [a,b])for(const event of events)assert.equal(JSON.stringify(relay.records.get(event.id)),JSON.stringify(event));
    const repaired=a.writes.length+b.writes.length;
    await replicas.restore(key);assert.equal(a.writes.length+b.writes.length,repaired);
  }finally{replicas.close();await a.close();await b.close();key.fill(0);}
});

test("readable saved chunks cannot replace acknowledgements from an unavailable replica",async()=>{
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
  try{
    const bundle=recoveryBundle(key,{...base,payload:{graph:randomBytes(100000).toString("hex")}});
    for(const relay of [a,b])for(const event of [bundle.event,...bundle.parts!])relay.records.set(event.id,event);
    b.rejectWrites=true;
    await assert.rejects(replicas.checkpoint(bundle.event,bundle.parts),/did not acknowledge/);
    assert.equal(b.reads.length,0);
    b.rejectWrites=false;await replicas.checkpoint(bundle.event,bundle.parts);
    assert.equal(b.reads.length,1);assert.equal(a.reads.length,2);
  }finally{replicas.close();await a.close();await b.close();key.fill(0);}
});

test("independent exit reads need one available replica and never repair or certify the rest of history", async () => {
  const a=await relayFixture();const b=await relayFixture();
  const replicas=new RecoveryReplicas([a.url,b.url]);const key=generateSecretKey();
  try {
    const exit=recoveryEvent(key,{...base,entity:"exit:fixture",payload:{kind:"exit",fixture:true}});
    const incomplete=recoveryEvent(key,{...base,entity:"operation:unrelated",revision:2,parent:"01".repeat(32)});
    a.records.set(exit.id,exit);a.records.set(incomplete.id,incomplete);
    b.disconnectOnRead=true;
    const records=await replicas.read(key);
    assert.equal(records.get("exit:fixture")?.event.id,exit.id);
    assert.equal(records.size,1);
    await assert.rejects(replicas.restore(key)); // Full authority still needs both complete replicas.
    assert.equal(a.writes.length+b.writes.length,0);
    b.disconnectOnRead=false;b.records.set(exit.id,exit);
    await assert.rejects(replicas.restore(key),/incomplete/);
    assert.equal(a.writes.length+b.writes.length,0);
  } finally { replicas.close();await a.close();await b.close(); }
});

test("asynchronous exit validation finishes before any archive repair", async () => {
  const a=await relayFixture();const b=await relayFixture();
  const replicas=new RecoveryReplicas([a.url,b.url]);const key=generateSecretKey();
  try {
    const event=recoveryEvent(key,base);a.records.set(event.id,event);
    await assert.rejects(replicas.restore(key,[],async () => {
      await Promise.resolve();
      throw new Error("invalid exit graph fixture");
    }),/invalid exit graph/);
    assert.equal(a.writes.length+b.writes.length,0);assert.equal(b.records.size,0);
  } finally { replicas.close();await a.close();await b.close(); }
});
async function until(relay: Awaited<ReturnType<typeof relayFixture>>, predicate: () => boolean) {
  while (!predicate()) await once(relay.changes, "change", { signal: AbortSignal.timeout(4000) });
}

test("live subscriptions, checkpoints and outbox reuse two sockets; reconnect only the failed relay incrementally", async t => {
  const a = await relayFixture(); const b = await relayFixture();
  const replicas = new RecoveryReplicas([a.url, b.url]);
  const key = generateSecretKey();
  const received = deferred();
  let changes = 0;
  try {
    const stop = replicas.watch(getPublicKey(key), () => { changes++; received.resolve(); });
    await Promise.all([until(a, () => a.reads.length === 1), until(b, () => b.reads.length === 1)]);
    const event = recoveryEvent(key, base);
    const started = performance.now();
    await Promise.all(Array.from({ length: 20 }, () => replicas.checkpoint(event)));
    const checkpointMs = performance.now() - started;
    assert.equal(a.writes.length, 1); assert.equal(b.writes.length, 1);
    assert.equal(a.reads.length, 2); assert.equal(b.reads.length, 2);
    assert.equal(changes, 0); // Own publication echoes never invalidate recovery.
    const remote = recoveryEvent(key, { ...base, entity: "remote:item" });
    a.publish(remote); b.publish(remote);
    await received.promise;
    await replicas.checkpoint(event); // Flush preceding websocket messages without a timing sleep.
    assert.equal(changes, 1);
    a.disconnect();
    const offline = recoveryEvent(key, { ...base, entity: "remote:offline" });
    a.records.set(offline.id, offline);
    await until(a, () => a.connections === 2 && a.reads.some((f, i) => i > 2 && !!f.since));
    await replicas.checkpoint(event);
    assert.equal(b.connections, 1);
    assert.ok(a.reads.filter(f => f.authors && !f.ids).every(f => f.since !== undefined));
    assert.equal(changes, 2);
    const writes = a.writes.length + b.writes.length;
    await replicas.restore(key);
    await replicas.restore(key);
    // Restore repairs only the offline record missing on b; unchanged audit publishes nothing.
    assert.equal(a.writes.length + b.writes.length, writes + 1);
    t.diagnostic(JSON.stringify({ fixture: "20 concurrent checkpoints", sockets: 2,
      publications: 2, exactReadbacks: 2, archiveReads: 0, checkpointWaitMs: +checkpointMs.toFixed(2) }));
    stop();
  } finally { replicas.close(); await a.close(); await b.close(); }
});

test("a stalled audit yields reserved capacity to both strict checkpoint readbacks", async t => {
  const a = await relayFixture(); const b = await relayFixture();
  const replicas = new RecoveryReplicas([a.url, b.url]);
  const key = generateSecretKey(); const hold = deferred();
  try {
    a.beforeRead = b.beforeRead = filter => filter.authors && !filter.ids ? hold.promise : Promise.resolve();
    const audit = replicas.restore(key);
    await Promise.all([until(a, () => a.reads.length === 1), until(b, () => b.reads.length === 1)]);
    const started = performance.now();
    await replicas.checkpoint(recoveryEvent(key, base));
    const checkpointWaitMs = performance.now() - started;
    assert.equal(a.reads.filter(f => f.ids).length, 1);
    assert.equal(b.reads.filter(f => f.ids).length, 1);
    hold.resolve(); await audit;
    t.diagnostic(JSON.stringify({ fixture: "checkpoint during blocked audit", checkpointWaitMs: +checkpointWaitMs.toFixed(2),
      waitedForAuditRelease: false }));
  } finally { hold.resolve(); replicas.close(); await a.close(); await b.close(); }
});

test("queue overload stays bounded, preserves financial capacity and retries exact rejected events", async t => {
  const a = await relayFixture(), b = await relayFixture();
  const replicas = new RecoveryReplicas([a.url, b.url]), key = generateSecretKey(), hold = deferred();
  const event = (entity: string) => recoveryEvent(key, { ...base, entity });
  const first = event("exit:held");
  const backgroundIDs = new Set([first.id]);
  const promotedIDs = new Set<string>();
  const pending: Promise<string[]>[] = [];
  try {
    a.beforeRead = b.beforeRead = filter => filter.ids?.some(id => backgroundIDs.has(id) && !promotedIDs.has(id)) ? hold.promise : Promise.resolve();
    pending.push(replicas.replicate(first, []));
    await Promise.all([until(a, () => a.reads.length === 1), until(b, () => b.reads.length === 1)]);
    // Two background jobs are held active; thirty pairs fill the sixty queued
    // background slots. The last pair is rejected without opening subscriptions.
    const background = Array.from({ length: 31 }, (_, i) => event(`exit:queued:${i}`));
    for (const record of background) {
      backgroundIDs.add(record.id);
      pending.push(replicas.replicate(record, []));
    }
    assert.deepEqual(await pending.at(-1), []);
    const financial = Array.from({ length: 3 }, (_, i) => event(`financial:queued:${i}`));
    const start = performance.now();
    const financialResults = Promise.allSettled(financial.map(record => replicas.checkpoint(record)));
    // Joining/promoting a queued exact event still works when every waiting
    // slot is occupied. Twenty hints reuse its two original publication jobs.
    promotedIDs.add(background[0].id);
    const joined = Promise.all(Array.from({length:20}, () => replicas.checkpoint(background[0])));
    const results = await financialResults;
    await joined;
    const waitMs = performance.now() - start;
    assert.deepEqual(results.map(result => result.status), ["fulfilled", "fulfilled", "rejected"]);
    assert.match((results[2] as PromiseRejectedResult).reason.message, /queue is full/);
    for (const relay of [a, b]) {
      assert.equal(relay.connections, 1);
      assert.equal(relay.writes.length, 4); // Held + promoted background + two barriers.
      assert.equal(relay.writes.filter(id => id === background[0].id).length, 1);
      assert.equal(relay.records.has(financial[2].id), false);
      assert.equal(relay.records.has(background.at(-1)!.id), false);
    }
    // Capacity is available again; retry the rejected original bytes, never a
    // rebuilt event. A full queue did not certify either barrier as successful.
    await replicas.checkpoint(financial[2]);
    hold.resolve();
    const completed = await Promise.all(pending);
    assert.equal(completed.filter(relays => relays.length === 2).length, 31);
    await replicas.checkpoint(background.at(-1)!);
    for (const relay of [a, b]) {
      assert.deepEqual(relay.records.get(financial[2].id), financial[2]);
      assert.deepEqual(relay.records.get(background.at(-1)!.id), background.at(-1));
    }
    t.diagnostic(JSON.stringify({fixture:"relay queue overload",maxQueued:64,backgroundQueueLimit:60,
      financialQueuedReserve:4,financialWaitMs:+waitMs.toFixed(2),waitedForBackgroundRelease:false,
      joinedHints:20,rejectedBackgroundJobs:2,rejectedFinancialJobs:2,sockets:2}));
  } finally {hold.resolve();replicas.close();await Promise.allSettled(pending);await a.close();await b.close();}
});

test("first acknowledgement cannot release a checkpoint; interrupted retries reuse exact event bytes", async () => {
  const a = await relayFixture(); const b = await relayFixture();
  const replicas = new RecoveryReplicas([a.url, b.url]);
  const key = generateSecretKey(); const hold = deferred();
  try {
    b.beforeRead = filter => filter.ids ? hold.promise : Promise.resolve();
    const event = recoveryEvent(key, base);
    let done = false;
    const pending = replicas.checkpoint(event).then(() => { done = true; });
    await until(b, () => b.reads.length === 1);
    await until(a, () => a.reads.length === 1);
    assert.equal(done, false);
    b.disconnect(); hold.resolve();
    await assert.rejects(pending, /disconnected|unavailable/);
    b.beforeRead = undefined;
    await replicas.checkpoint(event);
    assert.deepEqual([...a.records.values()][0], event);
    assert.deepEqual([...b.records.values()][0], event);
    assert.ok(a.writes.every(id => id === event.id));
    assert.ok(b.writes.every(id => id === event.id));
  } finally { hold.resolve(); replicas.close(); await a.close(); await b.close(); }
});

for (const kind of ["observed", "superseded", "lightning-result", "exit"] as const) test(`durable ${kind} outbox coalesces requests, retries only the missing replica and ignores unchanged records`, async t => {
  const a = await relayFixture(); const b = await relayFixture();
  const replicas = new RecoveryReplicas([a.url, b.url]);
  const account = crypto.randomUUID(); const key = generateSecretKey();
  let outbox = new RecoveryOutbox(account, replicas);
  try {
    const id = "01".repeat(32);
    const entity = kind === "exit" ? `exit:${id}:0` : kind==="lightning-result"?`lightning-result:${id}`:`financial:${id}:${kind}`;
    const payload = kind === "exit" ? { kind: "exit", fixture: true } : kind==="lightning-result"?{id,funding:"02".repeat(32),outcome:"paid"}:kind === "superseded" ? {stage:kind,replacement:"02".repeat(32)} : { stage: kind, arkTxid: id };
    const record = await queueRecovery(account, key, entity, payload);
    b.rejectWrites = true;
    await Promise.all(Array.from({ length: 20 }, () => outbox.flush()));
    assert.equal((await recoveryRecord(account, entity))?.pending, 1);
    assert.equal(a.writes.length, 1); assert.equal(b.writes.length, 1);
    outbox.close(); // Pending ciphertext and the successful replica survive restart.
    const completed=deferred();
    outbox = new RecoveryOutbox(account, replicas,records=>{if(records.some(row=>row.entity===entity))completed.resolve();});
    b.rejectWrites = false;
    await outbox.flush();
    assert.equal((await recoveryRecord(account,entity))?.pending,1,"restart does not bypass the route's retry deadline");
    assert.equal(b.writes.length,1);
    await completed.promise;
    assert.equal((await recoveryRecord(account, entity))?.pending, 0);
    assert.equal(a.writes.length, 1); assert.equal(b.writes.length, 2);
    const again = await queueRecovery(account, key, entity, payload);
    assert.equal(again.event.id, record.event.id);
    await outbox.flush();
    assert.equal(a.writes.length + b.writes.length, 3);
    assert.equal(a.connections, 1); assert.equal(b.connections, 1);
    assert.equal(a.reads.filter(f => f.authors && !f.ids).length + b.reads.filter(f => f.authors && !f.ids).length, 0);
    assert.deepEqual([0, 1, 2, 6, 100].map(retryDelay), [1000, 2000, 4000, 60000, 60000]);
    t.diagnostic(JSON.stringify({ fixture: `${kind} outbox, one failed replica then restart`, publications: 3,
      exactReadbacks: 2, unchangedPublications: 0, archiveReads: 0 }));
  } finally { outbox.close(); replicas.close(); await a.close(); await b.close(); }
});

test("financial checkpoints retain capacity while both background exit readbacks are held", async t => {
  const a=await relayFixture(),b=await relayFixture();
  const replicas=new RecoveryReplicas([a.url,b.url]);
  const account=crypto.randomUUID(),key=generateSecretKey(),hold=deferred();
  const outbox=new RecoveryOutbox(account,replicas);
  try {
    const exit=await queueRecovery(account,key,`exit:${"04".repeat(32)}:0`,{kind:"exit",fixture:true});
    a.beforeRead=b.beforeRead=filter=>filter.ids?.includes(exit.event.id)?hold.promise:Promise.resolve();
    const background=outbox.flush();
    await Promise.all([until(a,()=>a.reads.some(f=>f.ids?.includes(exit.event.id))),until(b,()=>b.reads.some(f=>f.ids?.includes(exit.event.id)))]);
    const financial=recoveryEvent(key,{...base,entity:"financial:fixture:submit"});
    const start=performance.now();await replicas.checkpoint(financial);
    const waitMs=performance.now()-start;
    assert.equal((await recoveryRecord(account,exit.entity))?.pending,1);
    assert.equal(a.connections,1);assert.equal(b.connections,1);
    hold.resolve();await background;
    t.diagnostic(JSON.stringify({fixture:"financial barrier during held exit replication",waitMs:+waitMs.toFixed(2),waitedForBackgroundReadback:false}));
  }finally {hold.resolve();outbox.close();replicas.close();await a.close();await b.close();}
});

test("unavailable background replicas retry with backoff and cancel on stop", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const account = crypto.randomUUID(); const key = generateSecretKey();
  const replicas = new RecoveryReplicas(["ws://127.0.0.1:1", "ws://127.0.0.1:2"]);
  let attempts = 0;
  t.mock.method(replicas, "replicate", async () => { attempts++; return []; });
  const outbox = new RecoveryOutbox(account, replicas);
  try {
    await queueRecovery(account, key, `financial:${"03".repeat(32)}:observed`,
      { stage: "observed", arkTxid: "03".repeat(32) });
    await outbox.flush();
    t.mock.timers.tick(999); assert.equal(attempts, 1);
    t.mock.timers.tick(1); await outbox.flush(); assert.equal(attempts, 2);
    t.mock.timers.tick(1999); assert.equal(attempts, 2);
    t.mock.timers.tick(1); await outbox.flush(); assert.equal(attempts, 3);
    outbox.close();
    t.mock.timers.tick(60_000); assert.equal(attempts, 3);
  } finally { outbox.close(); replicas.close(); }
});

test("checkpoint readback coalesces a live echo followed by the same historical event before EOSE",async()=>{
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
  try{
    const event=recoveryEvent(key,base);let echoes=0;
    a.beforeRead=async filter=>{if(filter.ids?.includes(event.id)){echoes++;a.publish(event);}};
    await replicas.checkpoint(event);
    assert.equal(echoes,1);assert.equal(a.records.get(event.id)?.sig,event.sig);assert.equal(b.records.get(event.id)?.sig,event.sig);
  }finally{replicas.close();await a.close();await b.close();key.fill(0);}
});

test("readback still rejects distinct records beyond its limit",async()=>{
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
  try{
    const first=recoveryEvent(key,base),second=recoveryEvent(key,{...base,entity:"other"});
    a.beforeRead=async()=>{a.publish(first);a.publish(second);};
    await assert.rejects(replicas.readEvents(replicas.relays[0],{ids:[first.id,second.id],limit:1}),/exceeded the read limit/);
  }finally{replicas.close();await a.close();await b.close();key.fill(0);}
});

test("three-replica outbox keeps the failed third copy pending and retries only that location",async()=>{
  const relays=await Promise.all([1,2,3].map(()=>relayFixture())),key=generateSecretKey(),account=crypto.randomUUID();
  const replicas=new RecoveryReplicas(relays.map(relay=>relay.url));
  let outbox=new RecoveryOutbox(account,replicas);
  try{
    const entity=`financial:${"aa".repeat(32)}:observed`;
    const record=await queueRecovery(account,key,entity,{stage:"observed",arkTxid:"aa".repeat(32)});
    relays[2].rejectWrites=true;await outbox.flush();outbox.close();
    const partial=await recoveryRecord(account,entity);
    assert.equal(partial?.pending,1);assert.equal(partial?.replicated?.length,2);
    const firstWrites=relays[0].writes.length,secondWrites=relays[1].writes.length;
    const completed=deferred();
    relays[2].rejectWrites=false;outbox=new RecoveryOutbox(account,replicas,records=>{if(records.some(row=>row.entity===entity))completed.resolve();});await outbox.flush();
    assert.equal((await recoveryRecord(account,entity))?.pending,1);await completed.promise;
    const complete=await recoveryRecord(account,entity);
    assert.equal(complete?.pending,0);assert.equal(complete?.replicated?.length,3);
    assert.equal(complete?.event.id,record.event.id);
    assert.equal(relays[0].writes.length,firstWrites);assert.equal(relays[1].writes.length,secondWrites);
    assert.ok(relays[2].records.has(record.event.id));
  }finally{outbox.close();replicas.close();key.fill(0);await Promise.all(relays.map(relay=>relay.close()));}
});
