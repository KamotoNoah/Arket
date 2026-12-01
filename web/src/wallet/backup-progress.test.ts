import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateSecretKey} from 'nostr-tools';
import {randomBytes} from 'node:crypto';
import {RecoveryReplicas} from './recovery';
import {RecoveryOutbox} from './recovery-outbox';
import {queueRecovery,recoveryRecord,saveRecovery,watchRecoveryRecords,retainRecoveryReplica,replicationCounts} from './recovery-store';
import type {BackupStatus} from './backup-status';
import {relayFixture} from '../../test/relay-fixture';
const gate=()=>{let resolve!:()=>void;return {promise:new Promise<void>(r=>resolve=r),resolve:()=>resolve()};};
const until=async(check:()=>boolean|Promise<boolean>,ms=2000)=>{const start=performance.now();while(!await check()&&performance.now()-start<ms)await new Promise(r=>setTimeout(r,10));assert.ok(await check(),'bounded eventual progress');};

test('healthy complete copies commit before an indefinitely held secondary, survive reload and retry only missing routes',async t=>{
 const relays=await Promise.all([relayFixture(),relayFixture(),relayFixture()]),key=generateSecretKey(),account=crypto.randomUUID(),hold=gate();
 let replicas=new RecoveryReplicas(relays.map(r=>r.url)),box:RecoveryOutbox|undefined,firstRun:Promise<void>|undefined,states:BackupStatus[]=[];
 try{
  const record=await queueRecovery(account,key,'exit:partial',{kind:'exit',graph:randomBytes(30000).toString('hex')},true);
  const publish=replicas.pool.publish.bind(replicas.pool);t.mock.method(replicas.pool,'publish',(...args:Parameters<typeof publish>)=>args[0][0]===replicas.relays[2]?[hold.promise.then(()=>publish(...args)[0])]:publish(...args));
  box=new RecoveryOutbox(account,replicas,()=>{},undefined,undefined,status=>states.push(status));const start=performance.now();firstRun=box.flush();
  await until(async()=>((await recoveryRecord(account,record.entity))?.replicated?.length??0)===2);
  const firstMs=performance.now()-start;assert.equal((await recoveryRecord(account,record.entity))?.pending,1);assert.equal(relays[2].writes.length,0);
  await until(()=>states.some(s=>s.batch===1&&s.destinations.filter(r=>r.copied===1).length===2));
  box.close();replicas.close();const before=relays.slice(0,2).map(r=>r.writes.length);
  // New owners know only durable replica evidence. Old route completion is stale.
  replicas=new RecoveryReplicas(relays.map(r=>r.url));box=new RecoveryOutbox(account,replicas);await box.flush();
  assert.equal((await recoveryRecord(account,record.entity))?.pending,0);
  assert.equal((await recoveryRecord(account,record.entity))?.event.id,record.event.id);assert.deepEqual(relays.slice(0,2).map(r=>r.writes.length),before);
  hold.resolve();await firstRun;assert.equal((await recoveryRecord(account,record.entity))?.replicated?.length,3);
  t.diagnostic(JSON.stringify({fixture:'held secondary then reopened owner',firstTwoDurableMs:Math.round(firstMs),healthyRepeatPublications:0,recordEffects:0,completeCopiesBeforeRelease:2,parts:record.parts?.length??0}));
 }finally{hold.resolve();box?.close();replicas.close();await firstRun;key.fill(0);await Promise.all(relays.map(r=>r.close()));}
});

test('false ACK and missing authenticated chunks never count as complete copies',async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),account=crypto.randomUUID();
 const box=new RecoveryOutbox(account,replicas);
 try{
  const record=await queueRecovery(account,key,'exit:missing',{kind:'exit',graph:randomBytes(50000).toString('hex')},true);assert.ok(record.parts?.length);
  b.beforeRead=async()=>{b.records.delete(record.parts![0].id);};await box.flush();
  assert.deepEqual((await recoveryRecord(account,record.entity))?.replicated,[replicas.relays[0]]);assert.equal((await recoveryRecord(account,record.entity))?.pending,1);
 }finally{box.close();replicas.close();await a.close();await b.close();key.fill(0);}
});

test('replica commits merge current metadata and reject changed events, post-open stale sessions and foreign routes',async()=>{
 const key=generateSecretKey(),account=crypto.randomUUID(),a='ws://127.0.0.1:1/',b='ws://127.0.0.1:2/';
 const record=await queueRecovery(account,key,'fixture:atomic',{kind:'exit'},true);let notifications=0;
 const stop=watchRecoveryRecords(account,()=>notifications++);
 try{
  await Promise.all([retainRecoveryReplica(account,record.entity,record.event.id,[a],[a,b]),retainRecoveryReplica(account,record.entity,record.event.id,[b],[a,b])]);
  const saved=await recoveryRecord(account,record.entity);assert.equal(saved?.pending,0);assert.deepEqual(new Set(saved?.replicated),new Set([a,b]));
  await retainRecoveryReplica(account,record.entity,record.event.id,[a],[a,b]);assert.equal(notifications,2,'unchanged proof has no notifications');
  await assert.rejects(retainRecoveryReplica(account,record.entity,'foreign',[a],[a,b]));
  await assert.rejects(retainRecoveryReplica(account,record.entity,record.event.id,['ws://foreign/'],[a,b]));
  await assert.rejects(retainRecoveryReplica(account,record.entity,record.event.id,[a],[a,b],()=>{throw Error('session changed');}),/session changed/);
  assert.equal(notifications,2);
  assert.deepEqual(await replicationCounts(account),{total:1,pending:0});
 }finally{stop();key.fill(0);}
});

test('outbox projection is bounded and unchanged wakes do not notify; new records during a pass remain pending',async()=>{
 const a=await relayFixture(),b=await relayFixture(),key=generateSecretKey(),account=crypto.randomUUID(),replicas=new RecoveryReplicas([a.url,b.url]),hold=gate(),states:BackupStatus[]=[];
 let box:RecoveryOutbox|undefined;
 try{
  box=new RecoveryOutbox(account,replicas,undefined,undefined,undefined,s=>states.push(s));await box.flush();await until(()=>states.some(s=>s.phase==='empty'));
  const initial=states.length;for(let i=0;i<10;i++)await box.flush();await new Promise(r=>setTimeout(r,20));assert.equal(states.length,initial);
  const original=replicas.pool.publish.bind(replicas.pool);let held=false;
  replicas.pool.publish=(...args)=>{if(args[0][0]===replicas.relays[1]&&!held){held=true;return [hold.promise.then(()=>original(...args)[0])];}return original(...args);};
  const first=await queueRecovery(account,key,'exit:first',{kind:'exit'},true),run=box.flush();
  await until(async()=>!!(await recoveryRecord(account,first.entity))?.replicated?.includes(replicas.relays[0]));
  await queueRecovery(account,key,'exit:new',{kind:'exit'},true);hold.resolve();await run;await box.flush();
  await until(()=>states.at(-1)?.pending===0);assert.equal((await replicationCounts(account)).pending,0);assert.ok(states.every(s=>s.batch<=4));
 }finally{hold.resolve();box?.close();replicas.close();await a.close();await b.close();key.fill(0);}
});

test('a stalled route across four records leaves the healthy route progressing, then closure discards old callbacks',async t=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),account=crypto.randomUUID(),hold=gate();
 const records=await Promise.all(Array.from({length:4},(_,i)=>queueRecovery(account,key,`exit:${i}`,{kind:'exit',i},true)));
 const publish=replicas.pool.publish.bind(replicas.pool);let stalled=0;
 t.mock.method(replicas.pool,'publish',(...args:Parameters<typeof publish>)=>args[0][0]===replicas.relays[1]?(stalled++,[hold.promise.then(()=>publish(...args)[0])]):publish(...args));
 const states:BackupStatus[]=[],box=new RecoveryOutbox(account,replicas,undefined,undefined,undefined,s=>states.push(s)),run=box.flush();
 try{
  await until(async()=> (await Promise.all(records.map(r=>recoveryRecord(account,r.entity)))).every(r=>r?.replicated?.includes(replicas.relays[0])===true));
  assert.equal(stalled,1,'one unavailable route cannot consume all background slots');
  box.close();replicas.close();const updates=states.length;hold.resolve();await run;await new Promise(r=>setTimeout(r,20));assert.equal(states.length,updates);
  for(const r of records){const saved=await recoveryRecord(account,r.entity);assert.equal(saved?.pending,1);assert.deepEqual(saved?.replicated,[replicas.relays[0]]);}
 }finally{hold.resolve();box.close();replicas.close();await run;await a.close();await b.close();key.fill(0);}
});

test('all routes offline retain exact work and show still pending, without repeated unchanged notifications',async()=>{
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]),key=generateSecretKey(),account=crypto.randomUUID(),states:BackupStatus[]=[];
 a.rejectWrites=b.rejectWrites=true;const record=await queueRecovery(account,key,'exit:offline',{kind:'exit'},true),box=new RecoveryOutbox(account,replicas,undefined,undefined,undefined,s=>states.push(s));
 try{
  await box.flush();await until(()=>states.at(-1)?.phase==='pending');
  assert.equal((await recoveryRecord(account,record.entity))?.pending,1);assert.equal((await recoveryRecord(account,record.entity))?.event.id,record.event.id);
  const before=states.length,writes=a.writes.length+b.writes.length;for(let i=0;i<10;i++)box.wake();await box.flush();await new Promise(r=>setTimeout(r,20));
  assert.equal(a.writes.length+b.writes.length,writes);assert.ok(states.length<=before+2,'unchanged backoff burst is coalesced');
 }finally{box.close();replicas.close();await a.close();await b.close();key.fill(0);}
});

test('aborted replica commit and route replacement retain exact pending records for retry',async t=>{
 const key=generateSecretKey(),account=crypto.randomUUID(),record=await queueRecovery(account,key,'exit:commit',{kind:'exit'},true),a='ws://127.0.0.1:1/',b='ws://127.0.0.1:2/';
 const opened=gate(),held=gate(),native=indexedDB.open.bind(indexedDB);let intercepted=true,release:()=>void=()=>{},owned=true;
 const mock=t.mock.method(indexedDB,'open',(...args:Parameters<typeof indexedDB.open>)=>{
  const request=native(...args);if(!intercepted)return request;intercepted=false;
  Object.defineProperty(request,'onsuccess',{set(callback){request.addEventListener('success',()=>{opened.resolve();release=()=>callback.call(request,new Event('success'));});}});return request;
 });
 try{
  const refused=assert.rejects(retainRecoveryReplica(account,record.entity,record.event.id,[a],[a,b],()=>{if(!owned)throw Error('session changed after open');}),/session changed/);
  await opened.promise;owned=false;release();await refused;mock.mock.restore();assert.equal((await recoveryRecord(account,record.entity))?.replicated,undefined);
  const changed=await queueRecovery(account,key,'exit:replacement',{kind:'exit'},true);await saveRecovery(account,{...changed,pending:0});
  const newer=await queueRecovery(account,key,changed.entity,{kind:'exit',revision:'new'},true);
  await assert.rejects(retainRecoveryReplica(account,changed.entity,changed.event.id,[a],[a,b]));assert.equal((await recoveryRecord(account,changed.entity))?.event.id,newer.event.id);
  // Transaction abort before persistence is never reported as a verified route.
  const store=IDBObjectStore.prototype.put;let fail=true;
  const abort=t.mock.method(IDBObjectStore.prototype,'put',function(this:IDBObjectStore,...args:Parameters<typeof store>){if(fail&&this.name==='records'){fail=false;this.transaction.abort();throw Error('fixture aborted replica commit');}return store.apply(this,args);});
  await assert.rejects(retainRecoveryReplica(account,record.entity,record.event.id,[a],[a,b]));abort.mock.restore();
  assert.equal((await recoveryRecord(account,record.entity))?.pending,1);await retainRecoveryReplica(account,record.entity,record.event.id,[a],[a,b]);
  assert.deepEqual((await recoveryRecord(account,record.entity))?.replicated,[a]);
 }finally{mock.mock.restore();held.resolve();key.fill(0);}
});


test('status counts never materialize history records',async t=>{
 const account=crypto.randomUUID(),key=generateSecretKey();await queueRecovery(account,key,'exit:count',{kind:'exit'},true);
 const mock=t.mock.method(IDBObjectStore.prototype,'getAll',()=>{throw Error('history rows materialized');});
 try{assert.deepEqual(await replicationCounts(account),{total:1,pending:1});}finally{mock.mock.restore();key.fill(0);}
});
