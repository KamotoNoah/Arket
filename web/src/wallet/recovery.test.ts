import {COORDINATOR,NETWORK} from "../protocol";
import {backupAuthTags} from "../release";
import {RECOVERY_TAG} from "./recovery";
import { test } from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, type Event } from "nostr-tools/pure";
import {
  RecoveryReplicas,
  MAX_RECOVERY_BYTES,
  decodeRecovery,
  recoveryEvent,
  recoveryHeads,
  recoveryDigest,
  validateReplicas,
  type RecoveryRecord,
} from "./recovery";
import {gzipSync} from "fflate";
import {encrypt,getConversationKey} from "nostr-tools/nip44";
import {getPublicKey} from "nostr-tools/pure";
import { relayFixture } from "../../test/relay-fixture";
const base: RecoveryRecord = {
  domain: "arket.recovery.v2",
  network: NETWORK,
  entity: "identity",
  revision: 1,
  parent: null,
  payload: { profile: "fixture" },
};

test("preview backup authentication uses the canonical relay only on the same-origin route",()=>{
  const canonical="ws://127.0.0.1:8195/relay", origin="https://preview.example";
  const own=[["relay","wss://preview.example/relay"],["challenge","relay-nonce"]];
  assert.deepEqual(backupAuthTags(own,origin,canonical),[...own,["relay",canonical]]);
  const remote=[["relay","wss://relay.example/relay"],["challenge","relay-nonce"]];
  assert.strictEqual(backupAuthTags(remote,origin,canonical),remote);
});

test("native backup authentication attaches aliases only for the installed routes",()=>{
  const route=`wss://${"b".repeat(56)}.onion/relay`;
  const canonical="ws://127.0.0.1:8195/relay";
  const installed={[route]:canonical};
  const tags=[["relay",route],["challenge","relay-nonce"]];
  assert.deepEqual(backupAuthTags(tags,undefined,undefined,installed),[...tags,["relay",canonical]]);
  const other=[["relay","wss://backup.example/relay"],["challenge","relay-nonce"]];
  assert.strictEqual(backupAuthTags(other,undefined,undefined,installed),other);
});

test("same-author recovery signatures from another deployment cannot be restored",()=>{
 const key=generateSecretKey(),local=recoveryEvent(key,base);
 const other=String(NETWORK)==="mainnet"?"mutinynet":"mainnet";
 assert.deepEqual(decodeRecovery(key,local),base);
 for(const tag of [`arket.recovery.v2:${other}:${COORDINATOR}`,`arket.recovery.v2:${NETWORK}:another-market`]){
   const signed=finalizeEvent({...local,tags:[["d",tag]]},key);
   assert.throws(()=>decodeRecovery(key,signed),/signature/);
   const ambiguous=finalizeEvent({...local,tags:[["d",RECOVERY_TAG],["d",tag]]},key);
   assert.throws(()=>decodeRecovery(key,ambiguous),/signature/);
 }
});

test("reservation admission authenticates both original archives without publishing or claiming an empty history is complete",async()=>{
  const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
  try{
    await assert.rejects(replicas.reservations(key),/no authenticated financial history/);
    const record={...base,entity:`financial:${"13".repeat(32)}:submit`,payload:{kind:"financial",stage:"submit",request:{fixture:true}}};
    const event=recoveryEvent(key,record);a.publish(event);
    assert.deepEqual((await replicas.reservations(key)).get(record.entity)?.record,record);
    assert.equal(b.records.size,0,"admission does not silently repair or acknowledge a checkpoint");
    b.disconnectOnRead=true;
    await assert.rejects(replicas.reservations(key),/unavailable|closed|disconnected|timed out/i);
    b.disconnectOnRead=false;
    b.publish(finalizeEvent({kind:event.kind,tags:event.tags,created_at:event.created_at,content:"malformed encrypted archive"},key));
    await assert.rejects(replicas.reservations(key),/signature|invalid|decrypt/i);
    assert.equal(a.writes.length+b.writes.length,0);
  }finally{replicas.close();key.fill(0);await a.close();await b.close();}
});

test("handover accepts identical immutable completion facts, retaining exact effect records and rejecting changed facts",()=>{
 const key=generateSecretKey(),id="13".repeat(32);
 try{
  for(const stage of ["observed","boarding-aborted","superseded"]){
   const payload=stage==="superseded"?{stage,replacement:id}:{stage,arkTxid:id};
   const record={...base,entity:`financial:${id}:${stage}`,payload};
   const a=recoveryEvent(key,record),b=recoveryEvent(key,record);
   assert.notEqual(a.id,b.id);
   const first=recoveryHeads(key,[a,b]).get(record.entity)!,second=recoveryHeads(key,[b,a]).get(record.entity)!;
   assert.equal(first.event.id,[a.id,b.id].sort()[0]);assert.equal(first.event.id,second.event.id);
   const changed=recoveryEvent(key,{...record,payload:stage==="superseded"?{stage,replacement:"14".repeat(32)}:{stage,arkTxid:"14".repeat(32)}});
   assert.throws(()=>recoveryHeads(key,[a,changed]),/fork/);
  }
  const record={...base,entity:`financial:${id}:submit`,payload:{stage:"submit",request:{fixture:true}}};
  assert.throws(()=>recoveryHeads(key,[recoveryEvent(key,record),recoveryEvent(key,record)]),/fork/);
  for(const outcome of ["paid","refunded"]){
   const result={...base,entity:`lightning-result:${id}`,payload:{id,funding:"14".repeat(32),outcome}};
   const a=recoveryEvent(key,result),b=recoveryEvent(key,result);
   assert.deepEqual(recoveryHeads(key,[a,b]).get(result.entity)?.record,result);
   for(const changed of [{...result.payload,outcome:outcome==="paid"?"refunded":"paid"},{...result.payload,funding:"15".repeat(32)},{...result.payload,id:"15".repeat(32)}])
    assert.throws(()=>recoveryHeads(key,[a,recoveryEvent(key,{...result,payload:changed})]),/fork/);
  }
 }finally{key.fill(0);}
});

test("independent copies of a content-addressed exit reconcile only for the exact payload",()=>{
 const key=generateSecretKey();
 try{
  for(const kind of ["escrow","exit"]){
   const payload={kind,package:"same saved bytes"};
   const record={...base,entity:`exit:${recoveryDigest(payload)}`,payload};
   const a=recoveryEvent(key,record),b=recoveryEvent(key,record);
   assert.notEqual(a.id,b.id);
   for(const events of [[a,b],[b,a]])
     assert.equal(recoveryHeads(key,events).get(record.entity)?.event.id,[a.id,b.id].sort()[0]);
   const altered=recoveryEvent(key,{...record,payload:{...payload,package:"different bytes"}});
   assert.throws(()=>recoveryHeads(key,[a,altered]),/fork/);
  }
 }finally{key.fill(0);}
});

test("two restored browsers can retire the same approval without losing either exact fact during audit repair",async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
 try{
  const record={...base,entity:`financial:${"13".repeat(32)}:superseded`,payload:{stage:"superseded",replacement:"14".repeat(32)}};
  const first=recoveryEvent(key,record),restored=recoveryEvent(key,record);
  a.records.set(first.id,first);b.records.set(restored.id,restored);
  const heads=await replicas.restore(key);
  assert.deepEqual(heads.get(record.entity)?.record,record);
  for(const relay of [a,b])for(const event of [first,restored])assert.deepEqual(relay.records.get(event.id),event);
  const writes=a.writes.length+b.writes.length;await replicas.restore(key);
  assert.equal(a.writes.length+b.writes.length,writes);
  const changed=recoveryEvent(key,{...record,payload:{stage:"superseded",replacement:"15".repeat(32)}});
  b.records.set(changed.id,changed);
  await assert.rejects(replicas.restore(key),/fork/);
  assert.equal(a.records.has(changed.id),false);
 }finally{key.fill(0);replicas.close();await a.close();await b.close();}
});

test("cold relay connections retain the complete bounded readback window",async t=>{
  t.mock.timers.enable({apis:["setTimeout","Date"],now:10000});
  const replicas=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"]),key=generateSecretKey();
  let opened=0,subscriptions=0;
  t.mock.method(replicas.pool,"ensureRelay",async()=>{
    opened++;await new Promise(resolve=>setTimeout(resolve,4000));
    return {subscribe:(_filters:unknown,handlers:{oneose:()=>void})=>{
      subscriptions++;const timer=setTimeout(handlers.oneose,4000);return {close:()=>clearTimeout(timer)};
    }} as unknown as Awaited<ReturnType<typeof replicas.pool.ensureRelay>>;
  });
  const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
  try{
    const reading=replicas.read(key,[]);await flush();assert.equal(opened,2);
    t.mock.timers.tick(4000);await flush();assert.equal(subscriptions,2);
    t.mock.timers.tick(4000);await flush();assert.equal((await reading).size,0);
  }finally{replicas.close();key.fill(0);}
});

test("audit repair joins a pending checkpoint publication after a replica failure",async t=>{
  const a=await relayFixture(),b=await relayFixture(),client=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
  const event=recoveryEvent(key,base);
  let release!:()=>void,started!:()=>void,publications=0;
  const held=new Promise<void>(resolve=>{release=resolve;}),pending=new Promise<void>(resolve=>{started=resolve;});
  try{
    b.rejectWrites=true;
    await assert.rejects(client.checkpoint(event),/acknowledge/);
    b.rejectWrites=false;
    const publish=client.pool.publish.bind(client.pool);
    t.mock.method(client.pool,"publish",(...args:Parameters<typeof publish>)=>{
      const [relays,eventToPublish,options]=args;
      if(relays.includes(client.relays[1])&&eventToPublish.id===event.id){
        publications++;
        // nostr-tools keeps one ACK resolver per relay/event ID. A second
        // concurrent publish would replace it and strand the first promise.
        assert.equal(publications,1,"audit bypassed the in-flight publication");
        started();
        return [held.then(()=>publish(relays,eventToPublish,options)[0])];
      }
      return publish(relays,eventToPublish,options);
    });
    const checkpoint=client.checkpoint(event);
    await pending;
    // The repair snapshot lacks B's event while its checkpoint is still waiting
    // for ACK. Release transport only after validation of that exact snapshot.
    const audit=client.restore(key,[event],()=>{queueMicrotask(release);});
    const [,heads]=await Promise.all([checkpoint,audit]);
    assert.equal(heads.get(base.entity)!.event.id,event.id);
    assert.equal(publications,1);
    for(const replica of [a,b]){
      assert.deepEqual(replica.records.get(event.id),event);
      assert.ok(replica.reads.some(filter=>filter.ids?.includes(event.id)));
    }
  }finally{release?.();client.close();key.fill(0);await a.close();await b.close();}
});

test("independent exit reads retain immutable Lightning terms and financial conflict evidence without unrelated history",async()=>{
 const a=await relayFixture(),b=await relayFixture(),client=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),id="12".repeat(32);
 try{
  const records=[{...base,entity:`renewal-sponsor:${crypto.randomUUID()}:${crypto.randomUUID()}`,payload:{kind:"trade-command"}},{...base,entity:`lightning:${id}`},{...base,entity:`lightning-send:${id}`},
   ...["submit","finalize","observed","boarding","boarding-finalize","boarding-aborted"].map(stage=>({...base,entity:`financial:${id}:${stage}`,payload:{stage}}))];
  const unrelated={...base,entity:"operation:unrelated",revision:2,parent:"ff".repeat(32)};
  const heads=await client.read(key,[...records,unrelated].map(record=>recoveryEvent(key,record)));
  assert.deepEqual([...heads.keys()].sort(),records.map(record=>record.entity).sort());
 }finally{client.close();key.fill(0);await a.close();await b.close();}
});
test("independent recovery retains current dispute deliveries without admitting obsolete outcome formats",async()=>{
 const a=await relayFixture(),b=await relayFixture(),client=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
 try{
  const entity=`bitcoin-outcome:${crypto.randomUUID()}:${"ab".repeat(32)}`;
  const event=recoveryEvent(key,{...base,entity,payload:{kind:"bitcoin-dispute-delivery",delivery:{}}});
  const unsupported=recoveryEvent(key,{...base,entity:"bitcoin-outcome:unsupported:inbox"});
  const records=await client.read(key,[event,unsupported]);
  assert.equal(records.size,1);assert.equal(records.get(entity)?.event.id,event.id);
 }finally{client.close();key.fill(0);await a.close();await b.close();}
});
function datedRecord(
  key: Uint8Array,
  record: RecoveryRecord,
  timestamp: number,
) {
  return finalizeEvent(
    { ...recoveryEvent(key, record), created_at: timestamp },
    key,
  );
}

test("recovery authenticates encryption, rejects branches and requires complete parent history", () => {
  const key = generateSecretKey();
  const event = recoveryEvent(key, base);
  assert.deepEqual(decodeRecovery(key, event), base);
  assert.ok(!event.content.includes("fixture"));
  assert.throws(() => decodeRecovery(generateSecretKey(), event));
  assert.throws(() =>
    decodeRecovery(key, {
      ...event,
      content: event.content.slice(0, -4) + "aaaa",
    }),
  );
  const next = recoveryEvent(key, {
    ...base,
    revision: 2,
    parent: event.id,
    payload: { profile: "changed" },
  });
  assert.equal(
    recoveryHeads(key, [next, event, event]).get("identity")!.event.id,
    next.id,
  );
  assert.throws(() => recoveryHeads(key, [next]), /incomplete/);
  const fork = recoveryEvent(key, {
    ...base,
    payload: { profile: "another-writer" },
  });
  assert.throws(() => recoveryHeads(key, [event, fork]), /fork/);
});

test("both independent relays must acknowledge and read back exact events on persistent connections", async () => {
  const a = await relayFixture();
  const b = await relayFixture();
  const client = new RecoveryReplicas([a.url, b.url]);
  const key = generateSecretKey();
  try {
    const event = recoveryEvent(key, base);
    await client.checkpoint(event);
    assert.ok(a.records.has(event.id) && b.records.has(event.id));
    await client.checkpoint(event); // exact event ID/ciphertext is reused
    assert.equal(a.records.size, 1);
    assert.equal(b.records.size, 1);
    assert.equal(
      (await client.restore(key)).get("identity")!.event.id,
      event.id,
    );
    assert.equal(a.connections, 1);
    assert.equal(b.connections, 1);
    b.hideRecords = true;
    await assert.rejects(client.checkpoint(event), /exact readback/);
    b.hideRecords = false;
    b.rejectWrites = true;
    await assert.rejects(client.checkpoint(event));
    b.rejectWrites = false;
    b.disconnectOnRead = true;
    await assert.rejects(client.restore(key), /disconnected|unavailable/);
  } finally {
    client.close();
    await a.close();
    await b.close();
  }
});

test("a restore refuses replica divergence and an archive it cannot conclusively read", async () => {
  const a = await relayFixture();
  const b = await relayFixture();
  const client = new RecoveryReplicas([a.url, b.url]);
  const key = generateSecretKey();
  try {
    const first = recoveryEvent(key, base);
    const fork = recoveryEvent(key, { ...base, payload: { profile: "fork" } });
    a.records.set(first.id, first);
    b.records.set(fork.id, fork);
    await assert.rejects(client.restore(key), /fork/);
    a.records.clear();
    b.records.clear();
    for (let i = 0; i < 201; i++) {
      const event = datedRecord(
        key,
        { ...base, entity: `item:${i}` },
        1_700_000_000,
      );
      a.records.set(event.id, event);
    }
    await assert.rejects(client.restore(key), /saturated timestamp/);
  } finally {
    client.close();
    await a.close();
    await b.close();
  }
});

test("full archive pages preserve boundary ties and every revision beyond the old 200-record limit", async () => {
  const a = await relayFixture();
  const b = await relayFixture();
  const client = new RecoveryReplicas([a.url, b.url]);
  const key = generateSecretKey();
  const expected = new Map<string, Event>();
  let first: Event | undefined;
  try {
    for (let i = 0; i < 450; i++) {
      const entity = `item:${Math.floor(i / 3)}`;
      const previous = expected.get(entity);
      const event = datedRecord(
        key,
        {
          ...base,
          entity,
          revision: (i % 3) + 1,
          parent: previous?.id ?? null,
          payload: { step: i },
        },
        1_700_000_000 + Math.floor(i / 10),
      );
      first ??= event;
      expected.set(entity, event);
      a.records.set(event.id, event);
      b.records.set(event.id, event);
    }
    const heads = await client.restore(key);
    assert.deepEqual(
      [...heads.values()].map((head) => head.event.id).sort(),
      [...expected.values()].map((e) => e.id).sort(),
    );
    assert.ok(a.reads.length >= 3 && b.reads.length >= 3);
    assert.ok(a.reads.every((filter) => filter.limit === 100));
    assert.equal(a.connections, 1);
    assert.equal(b.connections, 1);
    assert.equal(a.writes.length + b.writes.length, 0);
    // The missing parent is in the oldest page, not the initial batch.
    a.records.delete(first!.id);
    b.records.delete(first!.id);
    await assert.rejects(client.restore(key), /incomplete/);
    assert.equal(a.writes.length + b.writes.length, 0);
  } finally {
    client.close();
    await a.close();
    await b.close();
  }
});

test("restore joins long local chains and repairs only missing exact events including ancestors", async () => {
  const a = await relayFixture();
  const b = await relayFixture();
  const client = new RecoveryReplicas([a.url, b.url]);
  const key = generateSecretKey();
  const chain: Event[] = [];
  try {
    for (let revision = 1; revision <= 4; revision++) {
      const event = recoveryEvent(key, {
        ...base,
        revision,
        parent: chain.at(-1)?.id ?? null,
        payload: { revision },
      });
      chain.push(event);
      if (revision < 4) {
        a.records.set(event.id, event);
        b.records.set(event.id, event);
      }
    }
    assert.equal(
      (await client.restore(key, [chain[3]])).get("identity")!.event.id,
      chain[3].id,
    );
    assert.deepEqual(a.writes, [chain[3].id]);
    assert.deepEqual(b.writes, [chain[3].id]);
    // A stale local root is an ancestor, not a competing current writer.
    assert.equal(
      (await client.restore(key, [chain[0]])).get("identity")!.event.id,
      chain[3].id,
    );
    assert.equal(a.writes.length + b.writes.length, 2);
    a.records.delete(chain[1].id);
    await client.restore(key);
    assert.deepEqual(a.writes, [chain[3].id, chain[1].id]);
    assert.deepEqual(b.writes, [chain[3].id]);
    assert.ok(a.records.has(chain[1].id));
    assert.equal(recoveryHeads(key, a.records.values()).get("identity")!.event.id, chain[3].id);
    assert.equal(recoveryHeads(key, b.records.values()).get("identity")!.event.id, chain[3].id);
    const fork = recoveryEvent(key, {
      ...base,
      payload: { profile: "local-fork" },
    });
    await assert.rejects(client.restore(key, [fork]), /fork/);
    assert.equal(a.writes.length + b.writes.length, 3);
  } finally {
    client.close();
    await a.close();
    await b.close();
  }
});

test("repair refuses a replica that keeps its head but evicts an acknowledged ancestor", async () => {
  const a = await relayFixture();
  const b = await relayFixture();
  const client = new RecoveryReplicas([a.url, b.url]);
  const key = generateSecretKey();
  try {
    const root = recoveryEvent(key, base);
    const next = recoveryEvent(key, { ...base, revision: 2, parent: root.id, payload: { step: 2 } });
    a.records.set(root.id, root);
    b.records.set(root.id, root);
    b.records.set(next.id, next);
    a.evictOnPublish.add(root.id);
    await assert.rejects(client.restore(key), /complete history/);
    assert.ok(a.records.has(next.id));
    assert.ok(!a.records.has(root.id));
    assert.equal(b.writes.length, 0);
  } finally {
    client.close();
    await a.close();
    await b.close();
  }
});

test("an interrupted later page cannot repair or accept a partial archive; retry uses the same records", async () => {
  const a = await relayFixture();
  const b = await relayFixture();
  const client = new RecoveryReplicas([a.url, b.url]);
  const key = generateSecretKey();
  try {
    for (let i = 0; i < 210; i++) {
      const event = datedRecord(
        key,
        { ...base, entity: `item:${i}` },
        1_700_000_000 + i,
      );
      a.records.set(event.id, event);
      if (i > 0) b.records.set(event.id, event);
    }
    a.disconnectOnReadNumber = 2;
    await assert.rejects(client.restore(key), /disconnected|unavailable/);
    assert.equal(a.writes.length + b.writes.length, 0);
    a.disconnectOnReadNumber = 0;
    assert.equal((await client.restore(key)).size, 210);
    assert.equal(a.writes.length, 0);
    assert.equal(b.writes.length, 1);
    assert.equal(a.records.size, b.records.size);
  } finally {
    client.close();
    await a.close();
    await b.close();
  }
});

test("two distinct relay URLs are mandatory and credentials or insecure remote URLs are rejected", () => {
  assert.throws(() => validateReplicas(["wss://one.example"]));
  assert.throws(() =>
    validateReplicas(["wss://one.example", "wss://one.example/"]),
  );
  assert.throws(() =>
    validateReplicas(["ws://remote.example", "wss://two.example"]),
  );
  const onion = `ws://${"a".repeat(56)}.onion/relay`;
  assert.deepEqual(validateReplicas([onion, "wss://two.example"]), [onion, "wss://two.example/"]);
  assert.throws(() => validateReplicas(["ws://short.onion/relay", "wss://two.example"]));
  assert.throws(() =>
    validateReplicas(["wss://user:pass@one.example", "wss://two.example"]),
  );
  assert.deepEqual(validateReplicas(["wss://one.example","wss://two.example","wss://three.example"]),
    ["wss://one.example/","wss://two.example/","wss://three.example/"]);
  assert.throws(()=>validateReplicas(["wss://one.example","wss://two.example","wss://one.example/"]));
  assert.throws(()=>validateReplicas(["wss://one.example","wss://two.example","wss://three.example","wss://four.example"]));
});

test("multi-output exit material over 512 KiB keeps exact two-replica checkpoints and independent restore",async()=>{
 const a=await relayFixture(),b=await relayFixture(),client=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey();
 try{
  const record={...base,entity:"exit:large",payload:{signedMaterial:"x".repeat(900000)}},event=recoveryEvent(key,record);
  assert.ok(event.content.length<48*1024,"large signed material compresses before encryption");
  await client.checkpoint(event);
  assert.deepEqual(decodeRecovery(key,event),record);
  assert.equal((await client.restore(key)).get(record.entity)!.event.id,event.id);
  assert.throws(()=>recoveryEvent(key,{...record,payload:{signedMaterial:"x".repeat(MAX_RECOVERY_BYTES)}}),/too large/);
 }finally{client.close();await a.close();await b.close();key.fill(0);}
});

test("compressed recovery rejects forged lengths before installing any record",()=>{
 const key=generateSecretKey(),packed=gzipSync(new TextEncoder().encode(JSON.stringify(base))),pub=getPublicKey(key);
 const eventFor=(bytes:Uint8Array)=>finalizeEvent({kind:78,created_at:1,tags:[["d",RECOVERY_TAG]],
  content:encrypt("gzip:"+Buffer.from(bytes).toString("base64"),getConversationKey(key,pub))},key);
 new DataView(packed.buffer).setUint32(packed.length-4,1,true);
 assert.throws(()=>decodeRecovery(key,eventFor(packed)),/compressed recovery size/);
 new DataView(packed.buffer).setUint32(packed.length-4,MAX_RECOVERY_BYTES+1,true);
 assert.throws(()=>decodeRecovery(key,eventFor(packed)),/too large/);
 key.fill(0);packed.fill(0);
});

test("authenticated transaction references reject missing entries, malformed raw data and expansion overflow",()=>{
 const key=generateSecretKey(),pub=getPublicKey(key),conversation=getConversationKey(key,pub);
 const eventFor=(value:unknown)=>finalizeEvent({kind:78,created_at:1,tags:[["d",RECOVERY_TAG]],
   content:encrypt("gzip-refs:"+Buffer.from(gzipSync(new TextEncoder().encode(JSON.stringify(value)))).toString("base64"),conversation)},key);
 try{
  const text=JSON.stringify({...base,payload:{graph:"~arket.tx.0~~arket.tx.0~"}});
  for(const transactions of [[],["bad"],["ab".repeat(256),"ab".repeat(256)]])
   assert.throws(()=>decodeRecovery(key,eventFor({text,transactions})),/references?|too large/);
  assert.throws(()=>decodeRecovery(key,eventFor({text:JSON.stringify({...base,payload:{graph:"~arket.tx.0~".repeat(9)}}),
   transactions:["ab".repeat(150000)]})),/too large/);
  assert.throws(()=>decodeRecovery(key,eventFor({text:JSON.stringify({...base,payload:{graph:"~arket.tx.1~"}}),transactions:["ab".repeat(256)]})),/references?|too large/);
 }finally{key.fill(0);conversation.fill(0);}
});

for(const interruption of ["unavailable original","rejected candidate","incomplete history","conflicting history"] as const)
test(`replacement preserves exact history and retry: ${interruption}`,async()=>{
  const a=await relayFixture(),b=await relayFixture(),c=await relayFixture(),key=generateSecretKey();
  const replacement=new RecoveryReplicas([a.url,c.url]);
  try{
    const root=recoveryEvent(key,base),head=recoveryEvent(key,{...base,revision:2,parent:root.id,payload:{profile:"next"}});
    a.records.set(root.id,root);a.records.set(head.id,head);b.records.set(root.id,root);b.records.set(head.id,head);
    b.disconnectOnRead=true;
    if(interruption==="rejected candidate")c.rejectWrites=true;
    if(interruption==="incomplete history")a.records.delete(root.id);
    if(interruption==="conflicting history"){
      const fork=recoveryEvent(key,{...base,payload:{profile:"conflict"}});c.records.set(fork.id,fork);
    }
    const run=()=>replacement.restore(key,[head],undefined,[a.url,b.url]);
    if(interruption!=="unavailable original"){
      await assert.rejects(run(),error=>{
        const issue=(error as import("./types").RecoveryFailure).issue;
        assert.equal(issue?.kind,interruption==="rejected candidate"?"unavailable":interruption==="incomplete history"?"incomplete":"invalid");return true;
      });
      if(interruption!=="rejected candidate")assert.equal(c.writes.length,0);
      c.rejectWrites=false;c.records.clear();a.records.set(root.id,root);
    }
    assert.equal((await run()).get(base.entity)?.event.id,head.id);
    for(const relay of [a,c]){
      for(const event of [root,head]){
        assert.deepEqual(relay.records.get(event.id),event);
        assert.ok(relay.writes.includes(event.id));
      }
      assert.ok(relay.reads.some(filter=>filter.ids?.includes(root.id)&&filter.ids.includes(head.id)));
    }
    assert.deepEqual(b.records.get(head.id),head);
    const writes=a.writes.length+c.writes.length;await replacement.restore(key,[head]);assert.equal(a.writes.length+c.writes.length,writes);
  }finally{replacement.close();key.fill(0);await a.close();await b.close();await c.close();}
});

test("replacement cannot certify two empty candidates while both original archives are unavailable",async()=>{
  const a=await relayFixture(),b=await relayFixture(),c=await relayFixture(),d=await relayFixture(),key=generateSecretKey();
  const replacement=new RecoveryReplicas([c.url,d.url]);a.disconnectOnRead=true;b.disconnectOnRead=true;
  try{await assert.rejects(replacement.restore(key,[],undefined,[a.url,b.url]),/readable original archive/);assert.equal(c.writes.length+d.writes.length,0);}
  finally{replacement.close();key.fill(0);await Promise.all([a,b,c,d].map(relay=>relay.close()));}
});

test("replacement transfers complete saved chunks and rejects invalid retired-source records before any repair",async()=>{
  const {recoveryBundle}=await import("./recovery"),{randomBytes}=await import("node:crypto");
  const a=await relayFixture(),b=await relayFixture(),c=await relayFixture(),key=generateSecretKey(),replicas=new RecoveryReplicas([a.url,c.url]);
  try{
    const bundle=recoveryBundle(key,{...base,payload:{graph:randomBytes(120000).toString("hex")}}),events=[bundle.event,...bundle.parts??[]];
    assert.ok(events.length>2);
    for(const event of events)a.records.set(event.id,event);
    const invalid=finalizeEvent({...bundle.event,content:"invalid encrypted archive"},key);b.records.set(invalid.id,invalid);
    await assert.rejects(replicas.restore(key,[],undefined,[a.url,b.url]));assert.equal(a.writes.length+c.writes.length,0);
    b.records.clear();b.disconnectOnRead=true;
    await replicas.restore(key,[],undefined,[a.url,b.url]);
    for(const relay of [a,c])for(const event of events)assert.deepEqual(relay.records.get(event.id),event);
  }finally{replicas.close();key.fill(0);await Promise.all([a.close(),b.close(),c.close()]);}
});

test("three selected replicas all require exact readback and complete restoration",async()=>{
  const relays=await Promise.all([1,2,3].map(()=>relayFixture())),key=generateSecretKey();
  const pair=new RecoveryReplicas(relays.slice(0,2).map(relay=>relay.url));
  const all=new RecoveryReplicas(relays.map(relay=>relay.url));
  try{
    assert.equal(pair.matches(all.relays),false);assert.equal(all.matches(pair.relays),false);
    const parent=recoveryEvent(key,base),next=recoveryEvent(key,{...base,revision:2,parent:parent.id,payload:{profile:"next"}});
    await pair.checkpoint(parent);await pair.checkpoint(next);
    const restored=await all.restore(key,[],undefined,pair.relays);
    assert.equal(restored.get(base.entity)?.event.id,next.id);
    for(const relay of relays)assert.ok(relay.records.has(parent.id)&&relay.records.has(next.id));
    const writes=relays.reduce((sum,relay)=>sum+relay.writes.length,0);
    await all.restore(key);assert.equal(relays.reduce((sum,relay)=>sum+relay.writes.length,0),writes);
    const third=relays[2];third.disconnectOnRead=true;
    await assert.rejects(all.restore(key));
    third.disconnectOnRead=false;third.rejectWrites=true;
    const later=recoveryEvent(key,{...base,revision:3,parent:next.id,payload:{profile:"later"}});
    await assert.rejects(all.checkpoint(later));
    third.rejectWrites=false;await all.checkpoint(later);
    assert.ok(third.records.has(later.id));
    third.publish(recoveryEvent(key,{...base,revision:3,parent:next.id,payload:{profile:"conflict"}}));
    await assert.rejects(all.restore(key),/conflict|fork|branch/i);
  }finally{pair.close();all.close();key.fill(0);await Promise.all(relays.map(relay=>relay.close()));}
});
