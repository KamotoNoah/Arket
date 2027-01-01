import {COORDINATOR,NETWORK} from "../protocol";
import {backupAuthTags} from "../release";
import {
  RECOVERY_TAG,RecoveryReplicas,MAX_RECOVERY_BYTES,decodeRecovery,recoveryBundle,recoveryHeads,
  recoveryDigest,validateReplicas,type RecoveryRecord,
} from "./recovery";
import { test } from "node:test";
import assert from "node:assert/strict";
import {finalizeEvent,generateSecretKey,type Event,getPublicKey} from "nostr-tools/pure";
import {gzipSync} from "fflate";
import {encrypt,getConversationKey} from "nostr-tools/nip44";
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
 const key=generateSecretKey(),local=recoveryBundle(key,base).event;
 const other=String(NETWORK)==="mainnet"?"mutinynet":"mainnet";
 assert.deepEqual(decodeRecovery(key,local),base);
 for(const tag of [`arket.recovery.v2:${other}:${COORDINATOR}`,`arket.recovery.v2:${NETWORK}:another-market`]){
   const signed=finalizeEvent({...local,tags:[["d",tag]]},key);
   assert.throws(()=>decodeRecovery(key,signed),/signature/);
   const ambiguous=finalizeEvent({...local,tags:[["d",RECOVERY_TAG],["d",tag]]},key);
   assert.throws(()=>decodeRecovery(key,ambiguous),/signature/);
 }
});

test("a backup reader rejects other authors and event kinds before publishing",async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),other=generateSecretKey();
 const reader=new RecoveryReplicas([a.url,b.url],key);
 try{
  const foreign=recoveryBundle(other,base).event;
  const unrelated=finalizeEvent({kind:1,content:"other use",created_at:1,tags:[]},key);
  for(const event of [foreign,unrelated]){
   await assert.rejects(reader.checkpoint(event),/backup for this wallet/);
   await assert.rejects(reader.replicate(event,[]),/backup for this wallet/);
  }
  const oversized=finalizeEvent({kind:78,created_at:1,tags:[["d",RECOVERY_TAG]],content:"x".repeat(48*1024)},key);
  assert.throws(()=>decodeRecovery(key,oversized),/too large/);
  await assert.rejects(reader.checkpoint(oversized),/too large/);
  assert.equal(a.writes.length+b.writes.length,0);
 }finally{reader.close();key.fill(0);other.fill(0);await a.close();await b.close();}
});

test("reading a saved head authenticates both archives without publishing or repairing",async()=>{
  const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),replicas=new RecoveryReplicas([a.url,b.url],key);
  try{
    const record={...base,entity:`financial:${"13".repeat(32)}:submit`,payload:{kind:"financial",stage:"submit",request:{fixture:true}}};
    assert.equal(await replicas.readHead(record.entity),undefined);
    const event=recoveryBundle(key,record).event;a.publish(event);
    assert.deepEqual((await replicas.readHead(record.entity))?.record,record);
    assert.equal(b.records.size,0,"reading a head does not silently repair or acknowledge a checkpoint");
    b.disconnectOnRead=true;
    await assert.rejects(replicas.readHead(record.entity),/unavailable|closed|disconnected|timed out/i);
    b.disconnectOnRead=false;
    b.publish(finalizeEvent({kind:event.kind,tags:event.tags,created_at:event.created_at,content:"malformed encrypted archive"},key));
    await assert.rejects(replicas.readHead(record.entity),/signature|invalid|decrypt/i);
    assert.equal(a.writes.length+b.writes.length,0);
  }finally{replicas.close();key.fill(0);await a.close();await b.close();}
});

test("handover accepts identical immutable completion facts, retaining exact effect records and rejecting changed facts",()=>{
 const key=generateSecretKey(),id="13".repeat(32);
 try{
  for(const stage of ["observed","sale-retired","superseded"]){
   const payload=stage==="superseded"?{stage,replacement:id}:{stage,arkTxid:id};
   const record={...base,entity:`financial:${id}:${stage}`,payload};
   const a=recoveryBundle(key,record).event,b=recoveryBundle(key,record).event;
   assert.notEqual(a.id,b.id);
   const first=recoveryHeads(key,[a,b]).get(record.entity)!,second=recoveryHeads(key,[b,a]).get(record.entity)!;
   assert.equal(first.event.id,[a.id,b.id].sort()[0]);assert.equal(first.event.id,second.event.id);
   const changed=recoveryBundle(key,{...record,payload:stage==="superseded"?{stage,replacement:"14".repeat(32)}:{stage,arkTxid:"14".repeat(32)}}).event;
   assert.throws(()=>recoveryHeads(key,[a,changed]),/fork/);
  }
  const record={...base,entity:`financial:${id}:submit`,payload:{stage:"submit",request:{fixture:true}}};
  assert.throws(()=>recoveryHeads(key,[recoveryBundle(key,record).event,recoveryBundle(key,record).event]),/fork/);
  const refusal={...base,entity:`financial:${id}:admission-refused`,payload:{stage:"admission-refused",arkTxid:id,submitDigest:"14".repeat(32)}};
  const a=recoveryBundle(key,refusal).event,b=recoveryBundle(key,refusal).event;
  assert.deepEqual(recoveryHeads(key,[a,b]).get(refusal.entity)?.record,refusal);
  for(const changed of [{...refusal.payload,submitDigest:"15".repeat(32)},{...refusal.payload,arkTxid:"15".repeat(32)}])
   assert.throws(()=>recoveryHeads(key,[a,recoveryBundle(key,{...refusal,payload:changed}).event]),/fork/);
 }finally{key.fill(0);}
});

test("independent copies of a content-addressed exit reconcile only for the exact payload",()=>{
 const key=generateSecretKey();
 try{
  for(const kind of ["escrow","exit"]){
   const payload={kind,package:"same saved bytes"};
   const record={...base,entity:`exit:${recoveryDigest(payload)}`,payload};
   const a=recoveryBundle(key,record).event,b=recoveryBundle(key,record).event;
   assert.notEqual(a.id,b.id);
   for(const events of [[a,b],[b,a]])
     assert.equal(recoveryHeads(key,events).get(record.entity)?.event.id,[a.id,b.id].sort()[0]);
   const altered=recoveryBundle(key,{...record,payload:{...payload,package:"different bytes"}}).event;
   assert.throws(()=>recoveryHeads(key,[a,altered]),/fork/);
  }
 }finally{key.fill(0);}
});

test("two restored browsers can retire the same approval without losing either exact fact during audit repair",async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),replicas=new RecoveryReplicas([a.url,b.url],key);
 try{
  const record={...base,entity:`financial:${"13".repeat(32)}:superseded`,payload:{stage:"superseded",replacement:"14".repeat(32)}};
  const first=recoveryBundle(key,record).event,restored=recoveryBundle(key,record).event;
  a.records.set(first.id,first);b.records.set(restored.id,restored);
  const heads=await replicas.restore();
  assert.deepEqual(heads.get(record.entity)?.record,record);
  for(const relay of [a,b])for(const event of [first,restored])assert.deepEqual(relay.records.get(event.id),event);
  const writes=a.writes.length+b.writes.length;await replicas.restore();
  assert.equal(a.writes.length+b.writes.length,writes);
  const changed=recoveryBundle(key,{...record,payload:{stage:"superseded",replacement:"15".repeat(32)}}).event;
  b.records.set(changed.id,changed);
  await assert.rejects(replicas.restore(),/fork/);
  assert.equal(a.records.has(changed.id),false);
 }finally{key.fill(0);replicas.close();await a.close();await b.close();}
});

test("cold relay connections retain the complete bounded readback window",async t=>{
  t.mock.timers.enable({apis:["setTimeout","Date"],now:10000});
  const key=generateSecretKey(),replicas=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"], key);
  let opened=0,subscriptions=0;
  t.mock.method(replicas.pool,"ensureRelay",async()=>{
    opened++;await new Promise(resolve=>setTimeout(resolve,4000));
    return {subscribe:(_filters:unknown,handlers:{oneose:()=>void})=>{
      subscriptions++;const timer=setTimeout(handlers.oneose,4000);return {close:()=>clearTimeout(timer)};
    }} as unknown as Awaited<ReturnType<typeof replicas.pool.ensureRelay>>;
  });
  const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
  try{
    const reading=replicas.read([]);await flush();assert.equal(opened,2);
    t.mock.timers.tick(4000);await flush();assert.equal(subscriptions,2);
    t.mock.timers.tick(4000);await flush();assert.equal((await reading).size,0);
  }finally{replicas.close();key.fill(0);}
});

for(const mode of ["progress","duplicate","hard stop","late first record"] as const)
test("archive read deadline with "+mode,async t=>{
  const key=generateSecretKey(),replicas=new RecoveryReplicas(["ws://127.0.0.1:1","ws://127.0.0.1:2"],key);
  const events=[base,{...base,entity:"second"}].map(record=>recoveryBundle(key,record).event);
  t.after(()=>{replicas.close();key.fill(0);});
  t.mock.timers.enable({apis:["setTimeout","Date"],now:0});
  t.mock.method(performance,"now",()=>Date.now());
  type Handlers={onevent:(event:Event)=>void;oneose:()=>void};
  const readers:Handlers[]=[];
  t.mock.method(replicas.pool,"ensureRelay",async()=>({
    subscribe:(_filters:unknown,handlers:Handlers)=>{readers.push(handlers);return {close(){}};},
  }));
  const read=replicas.readHead(base.entity);
  for(let i=0;i<20&&readers.length<2;i++)await Promise.resolve();
  assert.equal(readers.length,2);
  if(mode==="late first record"){
    t.mock.timers.setTime(5100);
    for(const reader of readers)reader.onevent(events[0]);
  }else{
    t.mock.timers.tick(4000);
    for(const reader of readers)reader.onevent(events[0]);
    t.mock.timers.tick(1000);
    if(mode==="progress"){
      t.mock.timers.tick(1000);
      for(const reader of readers)reader.oneose();
      assert.equal((await read)?.event.id,events[0].id);
      return;
    }
    t.mock.timers.tick(3000);
    for(const reader of readers)reader.onevent(events[mode==="duplicate"?0:1]);
    t.mock.timers.tick(mode==="duplicate"?1000:2000);
  }
  for(const reader of readers)reader.oneose();
  await assert.rejects(read,{issue:{kind:"unavailable",service:"127.0.0.1",reason:"read-timeout"}});
});

test("audit repair joins a pending checkpoint publication after a replica failure",async t=>{
  const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),client=new RecoveryReplicas([a.url,b.url],key);
  const event=recoveryBundle(key,base).event;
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
    const audit=client.restore([event],()=>{queueMicrotask(release);});
    const [,heads]=await Promise.all([checkpoint,audit]);
    assert.equal(heads.get(base.entity)!.event.id,event.id);
    assert.equal(publications,1);
    for(const replica of [a,b]){
      assert.deepEqual(replica.records.get(event.id),event);
      assert.ok(replica.reads.some(filter=>filter.ids?.includes(event.id)));
    }
  }finally{release?.();client.close();key.fill(0);await a.close();await b.close();}
});

test("independent exit reads retain SDK swap terms and financial conflict evidence without unrelated history",async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),client=new RecoveryReplicas([a.url,b.url],key),id="12".repeat(32);
 try{
  const records=[{...base,entity:`renewal-sponsor:${crypto.randomUUID()}:${crypto.randomUUID()}`,payload:{kind:"trade-command"}},
   {...base,entity:`rfq:${id}`,payload:{id,family:"rfq",kind:"lightning_send",state:"pending"}},
   ...["submit","finalize","observed","superseded","admission-refused","sale-retired"].map(stage=>({...base,entity:`financial:${id}:${stage}`,payload:{stage}}))];
  const unrelated={...base,entity:"operation:unrelated",revision:2,parent:"ff".repeat(32)};
  const heads=await client.read([...records,unrelated].map(record=>recoveryBundle(key,record).event));
  assert.deepEqual([...heads.keys()].sort(),records.map(record=>record.entity).sort());
  const swap=records[1],parent=recoveryBundle(key,swap).event;
  const next={...swap,revision:2,parent:parent.id,payload:{...swap.payload,state:"settled"}};
  const child=recoveryBundle(key,next).event;
  assert.deepEqual((await client.read([child,parent])).get(swap.entity)?.record,next);
  await assert.rejects(client.read([parent,child,recoveryBundle(key,next).event]),/fork/);
  const evidence=recoveryBundle(key,records[0]).event;
  assert.deepEqual([...(await client.read([evidence,child])).keys()],[records[0].entity]);
  assert.throws(()=>recoveryHeads(key,[evidence,child]),/incomplete/);
 }finally{client.close();key.fill(0);await a.close();await b.close();}
});
test("independent recovery checks the content address of Bitcoin outcomes",async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),client=new RecoveryReplicas([a.url,b.url],key);
 try{
  const pkg={format:"arket.bitcoin-dispute.v1",trade:crypto.randomUUID()},payload={kind:"bitcoin-outcome",package:pkg};
  const entity=`bitcoin-outcome:${pkg.trade}:${recoveryDigest(pkg)}`;
  const event=recoveryBundle(key,{...base,entity,payload}).event;
  const mismatched=recoveryBundle(key,{...base,entity:`bitcoin-outcome:${pkg.trade}:${"ab".repeat(32)}`,payload}).event;
  const records=await client.read([event,mismatched]);
  assert.equal(records.size,1);assert.equal(records.get(entity)?.event.id,event.id);
 }finally{client.close();key.fill(0);await a.close();await b.close();}
});
function datedRecord(
  key: Uint8Array,
  record: RecoveryRecord,
  timestamp: number,
) {
  return finalizeEvent(
    { ...recoveryBundle(key, record).event, created_at: timestamp },
    key,
  );
}

test("recovery authenticates encryption, rejects branches and requires complete parent history", () => {
  const key = generateSecretKey();
  const event = recoveryBundle(key, base).event;
  assert.deepEqual(decodeRecovery(key, event), base);
  assert.ok(!event.content.includes("fixture"));
  assert.throws(() => decodeRecovery(generateSecretKey(), event));
  assert.throws(() =>
    decodeRecovery(key, {
      ...event,
      content: event.content.slice(0, -4) + "aaaa",
    }),
  );
  const next = recoveryBundle(key, {
    ...base,
    revision: 2,
    parent: event.id,
    payload: { profile: "changed" },
  }).event;
  assert.equal(
    recoveryHeads(key, [next, event, event]).get("identity")!.event.id,
    next.id,
  );
  assert.throws(() => recoveryHeads(key, [next]), /incomplete/);
  const fork = recoveryBundle(key, {
    ...base,
    payload: { profile: "another-writer" },
  }).event;
  assert.throws(() => recoveryHeads(key, [event, fork]), /fork/);
});

test("both independent relays must acknowledge and read back exact events on persistent connections", async () => {
  const a = await relayFixture();
  const b = await relayFixture();
  const key = generateSecretKey();
  const client = new RecoveryReplicas([a.url, b.url],key);
  try {
    const event = recoveryBundle(key, base).event;
    await client.checkpoint(event);
    assert.ok(a.records.has(event.id) && b.records.has(event.id));
    await client.checkpoint(event); // exact event ID/ciphertext is reused
    assert.equal(a.records.size, 1);
    assert.equal(b.records.size, 1);
    assert.equal(
      (await client.restore()).get("identity")!.event.id,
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
    await assert.rejects(client.restore(), /disconnected|unavailable/);
  } finally {
    client.close();
    await a.close();
    await b.close();
  }
});

test("a restore refuses replica divergence and an archive it cannot conclusively read", async () => {
  const a = await relayFixture();
  const b = await relayFixture();
  const key = generateSecretKey();
  const client = new RecoveryReplicas([a.url, b.url],key);
  try {
    const first = recoveryBundle(key, base).event;
    const fork = recoveryBundle(key, { ...base, payload: { profile: "fork" } }).event;
    a.records.set(first.id, first);
    b.records.set(fork.id, fork);
    await assert.rejects(client.restore(), /fork/);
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
    await assert.rejects(client.restore(), /saturated timestamp/);
    // A signed manifest with no part IDs invalidates the first page. Do
    // not defer authentication until after the saturated second page.
    const malformed = finalizeEvent({
      ...first, created_at: 1_700_000_001,
      tags: [["d", RECOVERY_TAG], ["t", "recovery-manifest"]],
    }, key);
    a.records.set(malformed.id, malformed);
    const reads = a.reads.length;
    await assert.rejects(client.restore(), {issue: {kind: "invalid"}});
    assert.equal(a.reads.length - reads, 1);
    assert.equal(a.writes.length + b.writes.length, 0);
  } finally {
    client.close();
    await a.close();
    await b.close();
  }
});

test("full archive pages preserve boundary ties and every revision beyond the old 200-record limit", async () => {
  const a = await relayFixture();
  const b = await relayFixture();
  const key = generateSecretKey();
  const client = new RecoveryReplicas([a.url, b.url],key);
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
    const heads = await client.restore();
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
    await assert.rejects(client.restore(), /incomplete/);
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
  const key = generateSecretKey();
  const client = new RecoveryReplicas([a.url, b.url],key);
  const chain: Event[] = [];
  try {
    for (let revision = 1; revision <= 4; revision++) {
      const event = recoveryBundle(key, {
        ...base,
        revision,
        parent: chain.at(-1)?.id ?? null,
        payload: { revision },
      }).event;
      chain.push(event);
      if (revision < 4) {
        a.records.set(event.id, event);
        b.records.set(event.id, event);
      }
    }
    assert.equal(
      (await client.restore([chain[3]])).get("identity")!.event.id,
      chain[3].id,
    );
    assert.deepEqual(a.writes, [chain[3].id]);
    assert.deepEqual(b.writes, [chain[3].id]);
    // A stale local root is an ancestor, not a competing current writer.
    assert.equal(
      (await client.restore([chain[0]])).get("identity")!.event.id,
      chain[3].id,
    );
    assert.equal(a.writes.length + b.writes.length, 2);
    a.records.delete(chain[1].id);
    await client.restore();
    assert.deepEqual(a.writes, [chain[3].id, chain[1].id]);
    assert.deepEqual(b.writes, [chain[3].id]);
    assert.ok(a.records.has(chain[1].id));
    assert.equal(recoveryHeads(key, a.records.values()).get("identity")!.event.id, chain[3].id);
    assert.equal(recoveryHeads(key, b.records.values()).get("identity")!.event.id, chain[3].id);
    const fork = recoveryBundle(key, {
      ...base,
      payload: { profile: "local-fork" },
    }).event;
    await assert.rejects(client.restore([fork]), /fork/);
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
  const key = generateSecretKey();
  const client = new RecoveryReplicas([a.url, b.url],key);
  try {
    const root = recoveryBundle(key, base).event;
    const next = recoveryBundle(key, { ...base, revision: 2, parent: root.id, payload: { step: 2 } }).event;
    a.records.set(root.id, root);
    b.records.set(root.id, root);
    b.records.set(next.id, next);
    a.evictOnPublish.add(root.id);
    await assert.rejects(client.restore(), /complete history/);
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
  const key = generateSecretKey();
  const client = new RecoveryReplicas([a.url, b.url],key);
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
    await assert.rejects(client.restore(), /disconnected|unavailable/);
    assert.equal(a.writes.length + b.writes.length, 0);
    a.disconnectOnReadNumber = 0;
    assert.equal((await client.restore()).size, 210);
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

test("exit material over 512 KiB keeps exact two-replica checkpoints and independent restore",async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),client=new RecoveryReplicas([a.url,b.url],key);
 try{
  const record={...base,entity:"exit:large",payload:{signedMaterial:"x".repeat(900000)}},event=recoveryBundle(key,record).event;
  assert.ok(event.content.length<48*1024,"large signed material compresses before encryption");
  await client.checkpoint(event);
  assert.deepEqual(decodeRecovery(key,event),record);
  assert.equal((await client.restore()).get(record.entity)!.event.id,event.id);
  for(const text of ["x".repeat(MAX_RECOVERY_BYTES),"出".repeat(Math.ceil(MAX_RECOVERY_BYTES/3))])
    assert.throws(()=>recoveryBundle(key,{...record,payload:{signedMaterial:text}}),/too large/);
 }finally{client.close();await a.close();await b.close();key.fill(0);}
});

test("a small trade backup compacts repeated signed material and preserves the complete record",()=>{
 const key=generateSecretKey();
 try{
  const payload={protocol:"arket.market.v1",signed:{terms:"交易".repeat(1000)}};
  const record={...base,entity:"command:"+crypto.randomUUID(),payload};
  const {event,parts}=recoveryBundle(key,record);
  assert.ok(event.content.length<2048);
  assert.deepEqual(decodeRecovery(key,event,parts),record);
 }finally{key.fill(0);}
});

test("compressed recovery rejects forged lengths before installing any record",()=>{
 const key=generateSecretKey(),packed=gzipSync(new TextEncoder().encode(JSON.stringify(base))),pub=getPublicKey(key);
 const eventFor=(bytes:Uint8Array)=>finalizeEvent({kind:78,created_at:1,tags:[["d",RECOVERY_TAG]],
  content:encrypt("gzip:"+Buffer.from(bytes).toString("base64"),getConversationKey(key,pub))},key);
 new DataView(packed.buffer).setUint32(packed.length-4,1,true);
 assert.throws(()=>decodeRecovery(key,eventFor(packed)),/compressed message size/);
 new DataView(packed.buffer).setUint32(packed.length-4,MAX_RECOVERY_BYTES+1,true);
 assert.throws(()=>decodeRecovery(key,eventFor(packed)),/too large/);
 key.fill(0);packed.fill(0);
});

for(const interruption of ["unavailable original","rejected candidate","incomplete history","conflicting history"] as const)
test(`replacement preserves exact history and retry: ${interruption}`,async()=>{
  const a=await relayFixture(),b=await relayFixture(),c=await relayFixture(),key=generateSecretKey();
  const replacement=new RecoveryReplicas([a.url,c.url], key);
  try{
    const root=recoveryBundle(key,base).event,head=recoveryBundle(key,{...base,revision:2,parent:root.id,payload:{profile:"next"}}).event;
    a.records.set(root.id,root);a.records.set(head.id,head);b.records.set(root.id,root);b.records.set(head.id,head);
    b.disconnectOnRead=true;
    if(interruption==="rejected candidate")c.rejectWrites=true;
    if(interruption==="incomplete history")a.records.delete(root.id);
    if(interruption==="conflicting history"){
      const fork=recoveryBundle(key,{...base,payload:{profile:"conflict"}}).event;c.records.set(fork.id,fork);
    }
    const run=()=>replacement.restore([head],undefined,[a.url,b.url]);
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
    const writes=a.writes.length+c.writes.length;await replacement.restore([head]);assert.equal(a.writes.length+c.writes.length,writes);
  }finally{replacement.close();key.fill(0);await a.close();await b.close();await c.close();}
});

test("replacement cannot certify two empty candidates while both original archives are unavailable",async()=>{
  const a=await relayFixture(),b=await relayFixture(),c=await relayFixture(),d=await relayFixture(),key=generateSecretKey();
  const replacement=new RecoveryReplicas([c.url,d.url], key);a.disconnectOnRead=true;b.disconnectOnRead=true;
  try{await assert.rejects(replacement.restore([],undefined,[a.url,b.url]),/readable original archive/);assert.equal(c.writes.length+d.writes.length,0);}
  finally{replacement.close();key.fill(0);await Promise.all([a,b,c,d].map(relay=>relay.close()));}
});

test("replacement transfers complete saved chunks and rejects invalid retired-source records before any repair",async()=>{
  const {randomBytes}=await import("node:crypto");
  const a=await relayFixture(),b=await relayFixture(),c=await relayFixture(),key=generateSecretKey(),replicas=new RecoveryReplicas([a.url,c.url], key);
  try{
    const bundle=recoveryBundle(key,{...base,payload:{graph:randomBytes(120000).toString("hex")}}),events=[bundle.event,...bundle.parts??[]];
    assert.ok(events.length>2);
    for(const event of events)a.records.set(event.id,event);
    const invalid=finalizeEvent({...bundle.event,content:"invalid encrypted archive"},key);b.records.set(invalid.id,invalid);
    await assert.rejects(replicas.restore([],undefined,[a.url,b.url]));assert.equal(a.writes.length+c.writes.length,0);
    b.records.clear();b.disconnectOnRead=true;
    await replicas.restore([],undefined,[a.url,b.url]);
    for(const relay of [a,c])for(const event of events)assert.deepEqual(relay.records.get(event.id),event);
  }finally{replicas.close();key.fill(0);await Promise.all([a.close(),b.close(),c.close()]);}
});

test("three selected replicas all require exact readback and complete restoration",async()=>{
  const relays=await Promise.all([1,2,3].map(()=>relayFixture())),key=generateSecretKey();
  const pair=new RecoveryReplicas(relays.slice(0,2).map(relay=>relay.url), key);
  const all=new RecoveryReplicas(relays.map(relay=>relay.url), key);
  try{
    assert.equal(pair.matches(all.relays),false);assert.equal(all.matches(pair.relays),false);
    const parent=recoveryBundle(key,base).event,next=recoveryBundle(key,{...base,revision:2,parent:parent.id,payload:{profile:"next"}}).event;
    await pair.checkpoint(parent);await pair.checkpoint(next);
    const restored=await all.restore([],undefined,pair.relays);
    assert.equal(restored.get(base.entity)?.event.id,next.id);
    for(const relay of relays)assert.ok(relay.records.has(parent.id)&&relay.records.has(next.id));
    const writes=relays.reduce((sum,relay)=>sum+relay.writes.length,0);
    await all.restore();assert.equal(relays.reduce((sum,relay)=>sum+relay.writes.length,0),writes);
    const third=relays[2];third.disconnectOnRead=true;
    await assert.rejects(all.restore());
    third.disconnectOnRead=false;third.rejectWrites=true;
    const later=recoveryBundle(key,{...base,revision:3,parent:next.id,payload:{profile:"later"}}).event;
    await assert.rejects(all.checkpoint(later));
    third.rejectWrites=false;await all.checkpoint(later);
    assert.ok(third.records.has(later.id));
    third.publish(recoveryBundle(key,{...base,revision:3,parent:next.id,payload:{profile:"conflict"}}).event);
    await assert.rejects(all.restore(),/conflict|fork|branch/i);
  }finally{pair.close();all.close();key.fill(0);await Promise.all(relays.map(relay=>relay.close()));}
});
