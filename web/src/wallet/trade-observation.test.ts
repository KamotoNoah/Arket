import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {generateSecretKey,getPublicKey} from "nostr-tools";
import {queueRecovery,pendingReplication,recoveryRecord,saveRecovery} from "./recovery-store";
import {decodeRecovery} from "./recovery";
import {deriveKeys,newPhrase,tradeActor} from "./keys";
import {standingOwner} from "./standing-store";
import {retainTradeContext,tradeRetention} from "./trade-follow-up";

const gate=()=>{let resolve!:()=>void;return {promise:new Promise<void>(done=>resolve=done),resolve:()=>resolve()};};
function fixture(options:{context?:(trade:any)=>Promise<void>;claim?:(trade:any)=>Promise<unknown>;recovery?:(trade:any)=>Promise<void>;durable?:boolean}={}){
 const keys=deriveKeys(newPhrase()),changed:unknown[]=[],journal={replicationChanged:async()=>{changed.push("replicated");}};
 const state:any={
  replicas:undefined,
  keys,
  financialJournal:journal,
  receiving:undefined,
  outbox:undefined,
  exitCollector:undefined,
  trades:()=>({account:options.claim??(async()=>{}),recoverRecipient:options.recovery??(async()=>{})}),
 };
 let owners=new Map<string,ReturnType<typeof tradeRetention>>();
 const ownerFor=(ownerKeys=state.keys,ownerJournal=state.financialJournal)=>{
  const key=ownerKeys.accountID;
  let owner=owners.get(key);
  if(!owner){
   owner=tradeRetention({
    capture:()=>()=>state.keys===ownerKeys&&state.financialJournal===ownerJournal,
    actor:trade=>tradeActor(ownerKeys,trade.id),
    retainContext:options.durable
     ?(trade,guard)=>retainTradeContext(trade,ownerKeys.accountID,ownerKeys.recovery,guard,undefined,value=>value)
     :async(trade,guard)=>{await (options.context??(async()=>{}))(trade);guard();},
    claim:trade=>state.trades().account(trade),
    recover:trade=>state.trades().recoverRecipient(trade),
    wake:()=>state.outbox?.wake(),
    retry:()=>state.outbox?.retry(),
   });
   owners.set(key,owner);
  }
  return owner;
 };
 state.observeTrade=(trade:any)=>ownerFor().observe(trade);
 state.retainObservedTrade=(id:string,ownerKeys:any,ownerJournal:any)=>ownerFor(ownerKeys,ownerJournal).retain(id);
 state.createOutbox=(ownerKeys:any,ownerJournal:any,backups:any)=>ownerFor(ownerKeys,ownerJournal).createOutbox(ownerKeys.accountID,backups,{
  current:()=>state.keys===ownerKeys&&state.financialJournal===ownerJournal,
  changed:acknowledged=>{
   if(acknowledged.some((saved:any)=>!saved.entity.startsWith("rfq:"))){
    void ownerJournal.replicationChanged(acknowledged);
   }
  },
 });
 const entries=()=>ownerFor().entries;
 const trade=(revision="1")=>({id:crypto.randomUUID(),revision,state:"completed",details:{generation:"one",ruling:{id:"fixture"}}});
 return {keys,journal,state,entries,trade,changed,close(){state.outbox?.close();for(const owner of owners.values())owner.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}};
}

test("confirmed independent cancellation accounts standing once while the peer return remains pending",async()=>{
 let claims=0,recovered=0;
 const f=fixture({claim:async trade=>{claims++;assert.equal(trade.state,"refunding");},recovery:async()=>{recovered++;}});
 try{
  const id=crypto.randomUUID(),actor=tradeActor(f.keys,id);
  const data={generation:"one",outcome:"early_refund",earlyCancellation:{returns:{[actor]:{preparation:{}}}}};
  const trade={id,maker:actor,taker:"other",state:"refunding",revision:"1",details:JSON.stringify(data)};
  f.state.observeTrade(trade);await f.state.retainObservedTrade(id,f.keys,f.journal);
  assert.equal(claims,0,"accepted preparation alone does not finish the participant");
  const confirmed={...trade,revision:"2",details:JSON.stringify({...data,earlyCancellation:{returns:{[actor]:{preparation:{},observed:"exact-return"}}}})};
  f.state.observeTrade(confirmed);await f.state.retainObservedTrade(id,f.keys,f.journal);
  assert.equal(claims,1);assert.equal(recovered,2);
  for(let i=0;i<20;i++)f.state.observeTrade(confirmed);
  await f.state.retainObservedTrade(id,f.keys,f.journal);
  assert.equal(claims,1);assert.equal(recovered,2);
 }finally{f.close();}
});

test("withdrawals of successive listings each claim once while an earlier receipt is still in flight",async()=>{
 const held=gate(),started=gate(),revisions:string[]=[];
 const f=fixture({claim:async trade=>{revisions.push(trade.revision);started.resolve();await held.promise;}});
 try{
  const first={...f.trade(),state:"withdrawn"};
  const next={...first,revision:"5",details:{generation:"two",outcome:"withdrawal"}};
  f.state.observeTrade(first);await started.promise;
  f.state.observeTrade(next);held.resolve();
  await f.state.retainObservedTrade(first.id,f.keys,f.journal);
  f.state.observeTrade({...next,revision:"6"});
  await f.state.retainObservedTrade(first.id,f.keys,f.journal);
  assert.deepEqual(revisions,["1","5"]);
 }finally{held.resolve();f.close();}
});

test("durable backups publish and retry while standing is held; close rejects stale preparation",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const entered=gate(),held=gate();let claims=0,contexts=0,published=0;
 const f=fixture({context:async()=>{contexts++;},claim:async()=>{claims++;entered.resolve();await held.promise;}});
 const replicas={relays:["fixture"],replicationReady:()=>true,replicate:async()=>{published++;return published===1?[]:["fixture"];}};
 const box=f.state.createOutbox(f.keys,f.journal,replicas);f.state.outbox=box;
 try{
  await queueRecovery(f.keys.accountID,generateSecretKey(),"ready:unrelated",{kind:"exit"});
  const trade=f.trade();f.state.observeTrade(trade);await entered.promise;
  await box.flush();assert.equal(published,1);assert.equal((await pendingReplication(f.keys.accountID)).length,1);
  t.mock.timers.tick(1000);await box.flush();assert.equal(published,2);assert.equal((await pendingReplication(f.keys.accountID)).length,0);
  await queueRecovery(f.keys.accountID,generateSecretKey(),"ready:later",{kind:"exit"});
  box.wake();t.mock.timers.tick(0);await box.flush();assert.equal(published,3,"a later durable backup also publishes while standing is held");
  assert.equal(claims,1);assert.equal(contexts,1,"successful context is not repeated while standing is held");
  held.resolve();await f.state.retainObservedTrade(trade.id,f.keys,f.journal);await box.flush();
  for(let i=0;i<20;i++){f.state.observeTrade(trade);await f.state.retainObservedTrade(trade.id,f.keys,f.journal);}
  assert.equal(claims,1);assert.equal(contexts,1);
  // A replaced account cannot inherit completion or continue publication.
  const old=gate(),started=gate();f.state.trades=()=>({account:async()=>{started.resolve();await old.promise;}});
  const other=f.trade();f.state.observeTrade(other);await started.promise;
  const running=f.state.retainObservedTrade(other.id,f.keys,f.journal);
  const oldEntries=f.entries();
  box.close();oldEntries.clear();f.state.keys={accountID:"replacement"};
  const callbacks=f.changed.length;old.resolve();await assert.rejects(running,/session changed/);
  t.mock.timers.tick(60000);assert.equal(published,3);
  assert.equal(f.changed.length,callbacks,"closed account publishes no late callback");
  assert.equal(oldEntries.size,0);
  t.diagnostic(JSON.stringify({fixture:"held standing, live outbox",publicationsWhileHeld:3,standingAttempts:1,contextAttempts:1,unchangedExtraWork:0}));
 }finally{held.resolve();f.close();}
});

for(const failed of ["context","standing"] as const)test(`retry only unfinished ${failed}, including before its first durable write`,async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 let contexts=0,claims=0;
 const f=fixture({context:async()=>{if(++contexts===1&&failed==="context")throw Error("storage aborted");},
  claim:async()=>{if(++claims===1&&failed==="standing")throw Error("pending write aborted");}});
 const box=f.state.createOutbox(f.keys,f.journal,{relays:[],replicationReady:()=>true,replicate:async()=>[]});f.state.outbox=box;
 try{
  const trade=f.trade();f.state.observeTrade(trade);
  await assert.rejects(f.state.retainObservedTrade(trade.id,f.keys,f.journal),/aborted/);
  await box.flush();await f.state.retainObservedTrade(trade.id,f.keys,f.journal);
  assert.equal(contexts,1);assert.equal(claims,1,"a flush does not bypass preparation backoff");
  t.mock.timers.tick(1000);
  await box.flush();await f.state.retainObservedTrade(trade.id,f.keys,f.journal);
  assert.equal(contexts,failed==="context"?2:1);assert.equal(claims,failed==="standing"?2:1);
  for(let i=0;i<20;i++){f.state.observeTrade(trade);await box.flush();}
  assert.equal(contexts,failed==="context"?2:1);assert.equal(claims,failed==="standing"?2:1);
 }finally{f.close();}
});

for(const failed of ["context","standing"] as const)test(`busy outbox respects ${failed} backoff without delaying backups or fresh observations`,{timeout:5000},async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const attempts={context:0,standing:0},seen:string[]=[],claims:string[]=[],contexts:string[]=[];
 let fail=true;const freshPublished=gate(),f=fixture({
  context:async trade=>{contexts.push(trade.id+":"+trade.revision);if(trade.id==="failed"){attempts.context++;if(failed==="context"&&fail)throw Error("persistent context failure");}},
  claim:async trade=>{claims.push(trade.id+":"+trade.revision);if(trade.id==="failed"){attempts.standing++;if(failed==="standing"&&fail)throw Error("persistent standing failure");}},
 });
 const box=f.state.createOutbox(f.keys,f.journal,{relays:["fixture"],replicationReady:()=>true,replicate:async(event:{id:string})=>{seen.push(event.id);if(seen.length===41)freshPublished.resolve();return ["fixture"];}});f.state.outbox=box;
 const settled=async()=>{await f.entries().get("failed")?.work?.catch(()=>{});};
 try{
  const key=generateSecretKey();
  for(let i=0;i<40;i++)await queueRecovery(f.keys.accountID,key,`ready:${i}`,{kind:"exit",i});
  const trade={...f.trade(),id:"failed"};f.state.observeTrade(trade);
  await assert.rejects(f.state.retainObservedTrade(trade.id,f.keys,f.journal),/persistent/);
  await box.flush();await settled();
  assert.equal(seen.length,40);assert.equal((await pendingReplication(f.keys.accountID)).length,0);
  assert.deepEqual(attempts,{context:1,standing:1},"every ready batch shares the original retry deadline");
  assert.ok(f.entries().get("failed")?.trade,"skipped retry remains unfinished");
  const fresh=f.trade();f.state.observeTrade(fresh);await f.state.retainObservedTrade(fresh.id,f.keys,f.journal);
  assert.ok(contexts.includes(fresh.id+":1"));assert.ok(claims.includes(fresh.id+":1"));
  f.state.observeTrade({...trade,revision:"2"});
  const newer=f.state.retainObservedTrade(trade.id,f.keys,f.journal);
  if(failed==="context")await assert.rejects(newer,/persistent/);else await newer;
  assert.ok(contexts.includes("failed:2"),"new context revision progresses before an older failure's deadline");
  assert.equal(claims.filter(value=>value.startsWith("failed:")).length,1,"a newer context never retries or replaces the exact standing claim early");
  await queueRecovery(f.keys.accountID,key,"ready:fresh",{kind:"exit"});box.wake();
  t.mock.timers.tick(0);await freshPublished.promise;await box.flush();await settled();
  assert.equal(seen.length,41);assert.equal(attempts[failed],failed==="context"?2:1);
  // Context revision 2 also failed and must retain the original deadline.
  t.mock.timers.tick(999);await box.flush();await settled();
  assert.equal(attempts[failed],failed==="context"?2:1);
  t.mock.timers.tick(1);await box.flush();await settled();
  assert.equal(attempts[failed],failed==="context"?3:2);
  fail=false;t.mock.timers.tick(1999);await box.flush();await settled();
  assert.equal(attempts[failed],failed==="context"?3:2);
  t.mock.timers.tick(1);await box.flush();await settled();
  assert.equal(attempts[failed],failed==="context"?4:3);
  assert.equal(f.entries().get("failed")?.trade,undefined);
  if(failed==="standing")assert.deepEqual(claims.filter(value=>value.startsWith("failed:")),["failed:1","failed:1","failed:1"]);
  t.diagnostic(JSON.stringify({fixture:`busy ${failed} failure`,readyBackups:40,failedAttemptsBeforeDeadline:1,successfulPartAttempts:1,freshBackupBeforeDeadline:true}));
 }finally{f.close();}
});

for(const failed of ["context","standing"] as const)test(`closing the outbox cancels ${failed} retries without blocking a replacement account`,async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});let attempts=0,fresh=0;
 const step=async(trade:any)=>{if(trade.id==="failed"){attempts++;throw Error("storage aborted");}fresh++;};
 const f=fixture({[failed==="context"?"context":"claim"]:step});
 const box=f.state.createOutbox(f.keys,f.journal,{relays:[],replicationReady:()=>true,replicate:async()=>[]});f.state.outbox=box;
 try{
  const trade={...f.trade(),id:"failed"};f.state.observeTrade(trade);
  await assert.rejects(f.state.retainObservedTrade(trade.id,f.keys,f.journal),/aborted/);
  const oldEntries=f.entries();
  box.close();oldEntries.clear();f.state.keys={accountID:crypto.randomUUID()};f.state.financialJournal={};
  f.state.outbox=f.state.createOutbox(f.state.keys,f.state.financialJournal,{relays:[],replicationReady:()=>true,replicate:async()=>[]});
  const next=f.trade();f.state.observeTrade(next);
  await f.state.retainObservedTrade(next.id,f.state.keys,f.state.financialJournal);
  t.mock.timers.tick(60000);await f.state.outbox.flush();
  assert.equal(attempts,1);assert.equal(fresh,1,"the replacement account has no inherited retry delay");
  assert.equal(oldEntries.has("failed"),false);
 }finally{f.close();}
});

test("failed retention retains exponential outbox backoff while publication is idle",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});let contexts=0,claims=0,fail=true;
 const f=fixture({context:async()=>{contexts++;if(fail)throw Error("storage aborted");},claim:async()=>{claims++;}});
 const box=f.state.createOutbox(f.keys,f.journal,{relays:[],replicationReady:()=>true,replicate:async()=>[]});f.state.outbox=box;
 try{
  const trade=f.trade();f.state.observeTrade(trade);await assert.rejects(f.state.retainObservedTrade(trade.id,f.keys,f.journal),/aborted/);
  const settled=async()=>{await [...f.entries().values()][0]?.work?.catch(()=>{});};
  t.mock.timers.tick(999);assert.equal(contexts,1);
  t.mock.timers.tick(1);await box.flush();await settled();assert.equal(contexts,2);
  t.mock.timers.tick(1999);assert.equal(contexts,2);
  t.mock.timers.tick(1);await box.flush();await settled();assert.equal(contexts,3);
  fail=false;t.mock.timers.tick(3999);assert.equal(contexts,3);
  t.mock.timers.tick(1);await box.flush();await settled();
  assert.equal(contexts,4);assert.equal(claims,1);
 }finally{f.close();}
});

test("a retention retry runs while an unrelated publication remains held",{timeout:5000},async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});const entered=gate(),held=gate(),fail=gate(),recovered=gate();let claims=0,contexts=0;
 const f=fixture({context:async()=>{contexts++;},claim:async()=>{if(++claims===1){await fail.promise;throw Error("standing write aborted");}recovered.resolve();}});
 const box=f.state.createOutbox(f.keys,f.journal,{relays:["fixture"],replicationReady:()=>true,replicate:async()=>{entered.resolve();await held.promise;return ["fixture"];}});f.state.outbox=box;
 try{
  await queueRecovery(f.keys.accountID,generateSecretKey(),"ready:held",{kind:"exit"});
  const trade=f.trade();f.state.observeTrade(trade);const first=f.state.retainObservedTrade(trade.id,f.keys,f.journal);
  const publishing=box.flush();await entered.promise;
  fail.resolve();await assert.rejects(first,/aborted/);
  t.mock.timers.tick(1000);await recovered.promise;
  await f.state.retainObservedTrade(trade.id,f.keys,f.journal);
  assert.equal(claims,2);assert.equal(contexts,1);assert.equal((await pendingReplication(f.keys.accountID)).length,1);
  held.resolve();await publishing;assert.equal((await pendingReplication(f.keys.accountID)).length,0);
 }finally{fail.resolve();held.resolve();f.close();}
});

test("newer context survives a held claim, whose exact original row is retained",async()=>{
 const entered=gate(),held=gate(),contexts:string[]=[],claims:string[]=[];
 const f=fixture({context:async trade=>{contexts.push(trade.revision);},
  claim:async trade=>{claims.push(trade.revision);entered.resolve();await held.promise;}});
 try{
  const first=f.trade();f.state.observeTrade(first);await entered.promise;
  f.state.observeTrade({...first,revision:"2"});held.resolve();await f.state.retainObservedTrade(first.id,f.keys,f.journal);
  assert.deepEqual(contexts,["1","2"]);assert.deepEqual(claims,["1"]);
  f.state.observeTrade({...first,revision:"3"});await f.state.retainObservedTrade(first.id,f.keys,f.journal);
  assert.deepEqual(contexts,["1","2","3"]);assert.deepEqual(claims,["1"]);
  for(let i=0;i<270;i++){const trade=f.trade();f.state.observeTrade(trade);await f.state.retainObservedTrade(trade.id,f.keys,f.journal);}
  assert.equal([...f.entries().values()].filter(entry=>!entry.trade).length,256);
  assert.equal([...f.entries().values()].some(entry=>entry.trade||entry.claim),false);
 }finally{held.resolve();f.close();}
});

test("completed observation duplicates perform no production recovery or standing storage work",async t=>{
 const f=fixture({durable:true}),id=crypto.randomUUID(),actor=tradeActor(f.keys,id),service=getPublicKey(generateSecretKey());
 const owner=standingOwner(f.keys,[],{service:async()=>service,current:()=>{}});
 await owner.admit(id,actor);
 f.state.trades=()=>({account:async(trade:any)=>{
  const scope=(await owner.statusProof(id,actor))!;
  const claim=(await owner.observe(id,actor,{count:0,revision:"1",ready:true,closed:false},scope.generation))!;
  await owner.complete(id,{trade,command_id:crypto.randomUUID()},claim.payload);
  await owner.projection();
 }});
 const trade={...f.trade(),id,state:"withdrawn"};
 try{
  f.state.observeTrade(trade);await f.state.retainObservedTrade(id,f.keys,f.journal);
  const calls:Record<string,number>={};
  for(const method of ["get","getAll","getAllKeys","openCursor","put"] as const){
   const original=IDBObjectStore.prototype[method];
   t.mock.method(IDBObjectStore.prototype,method,function(this:IDBObjectStore,...args:any[]){
    const key=this.name+"."+method;calls[key]=(calls[key]??0)+1;return (original as Function).apply(this,args);
   });
  }
  for(let i=0;i<20;i++){f.state.observeTrade(trade);await f.state.retainObservedTrade(id,f.keys,f.journal);}
  assert.deepEqual(calls,{});
  t.diagnostic(JSON.stringify({fixture:"completed observation storage",hints:20,recoveryGets:0,vaultGets:0,vaultCursors:0,financialCommands:0}));
 }finally{f.close();}
});

test("a newer retained context progresses through the real outbox without repeating standing",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 let claims=0;const publications:string[]=[],held=gate();
 const f=fixture({durable:true,claim:async()=>{claims++;}}),id=crypto.randomUUID();
 const box=f.state.createOutbox(f.keys,f.journal,{relays:["fixture"],replicationReady:()=>true,replicate:async(event:{id:string})=>{publications.push(event.id);await held.promise;return ["fixture"];}});f.state.outbox=box;
 try{
  const first={...f.trade(),id};f.state.observeTrade(first);await f.state.retainObservedTrade(id,f.keys,f.journal);
  assert.ok((await pendingReplication(f.keys.accountID)).some(record=>record.entity===`trade-context:${id}`));
  // Current-format storage bookkeeping can be absent after an interrupted
  // admission. Its exact pending ciphertext must publish before the update.
  const saved=(await recoveryRecord(f.keys.accountID,`trade-context:${id}`))!;
  await saveRecovery(f.keys.accountID,{...saved,background:undefined});
  f.state.observeTrade({...first,revision:"2"});
  await assert.rejects(f.state.retainObservedTrade(id,f.keys,f.journal),/pending recovery record/);
  held.resolve();
  await box.flush();
  assert.ok(publications.includes(saved.event.id),"the exact older ciphertext publishes before replacement");
  t.mock.timers.tick(1000);await box.flush();
  await f.state.retainObservedTrade(id,f.keys,f.journal);
  const current=(await recoveryRecord(f.keys.accountID,`trade-context:${id}`))!;
  const decoded=decodeRecovery(f.keys.recovery,current.event,current.parts);
  assert.equal((decoded.payload.trade as {revision:string}).revision,"2");assert.equal(decoded.parent,saved.event.id);
  assert.equal(claims,1);
  await box.flush();f.entries().clear();
  f.state.observeTrade(first);await f.state.retainObservedTrade(id,f.keys,f.journal);
  const afterColdRead=(await recoveryRecord(f.keys.accountID,`trade-context:${id}`))!;
  assert.equal(afterColdRead.event.id,current.event.id,"completed-metadata eviction cannot roll durable context back");
 }finally{held.resolve();f.close();}
});

test("terminal recipient recovery retries independently, coalesces hints and keeps ready backups publishing",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});let saves=0,published=0;
 const f=fixture({recovery:async()=>{if(++saves===1)throw Error("recipient commit aborted");}});
 const box=f.state.createOutbox(f.keys,f.journal,{relays:["fixture"],replicationReady:()=>true,replicate:async()=>{published++;return ["fixture"];}});f.state.outbox=box;
 try{
  const trade={...f.trade(),details:{generation:"one",preparation:{exact:"retained"}}};
  f.state.observeTrade(trade);await assert.rejects(f.state.retainObservedTrade(trade.id,f.keys,f.journal),/commit aborted/);
  await queueRecovery(f.keys.accountID,generateSecretKey(),"ready:independent",{kind:"exit"});
  for(let i=0;i<20;i++){f.state.observeTrade(trade);await box.flush();}
  assert.equal(saves,1);assert.equal(published,1,"durable backup progresses during recipient save backoff");
  t.mock.timers.tick(1000);await box.flush();await f.state.retainObservedTrade(trade.id,f.keys,f.journal);
  assert.equal(saves,2);
  for(let i=0;i<20;i++){f.state.observeTrade(trade);await box.flush();}
  assert.equal(saves,2,"completed unchanged observations repeat no recipient reads or commits");
 }finally{f.close();}
});

test("held recipient import retains a newer observation and rejects late account results",async()=>{
 const held=gate(),started=gate();let saves=0;
 const f=fixture({recovery:async()=>{if(++saves===1){started.resolve();await held.promise;}}});
 const trade={...f.trade(),details:{generation:"one",preparation:{exact:"retained"}}};
 try{
  f.state.observeTrade(trade);await started.promise;
  for(let i=0;i<20;i++)f.state.observeTrade(trade);
  f.state.observeTrade({...trade,revision:"2"});held.resolve();await f.state.retainObservedTrade(trade.id,f.keys,f.journal);
  assert.equal(saves,2);assert.equal(f.entries().values().next().value?.trade,undefined);
  const pending=gate(),entered=gate();
  f.state.trades=()=>({account:async()=>{},recoverRecipient:async()=>{entered.resolve();await pending.promise;}});
  const next={...trade,id:crypto.randomUUID()};f.state.observeTrade(next);await entered.promise;
  const work=f.state.retainObservedTrade(next.id,f.keys,f.journal);f.state.keys={accountID:"replacement"};pending.resolve();
  await assert.rejects(work,/session changed/);
 }finally{held.resolve();f.close();}
});
