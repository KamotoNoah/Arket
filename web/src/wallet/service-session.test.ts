import {test} from 'node:test';
import assert from 'node:assert/strict';
import {serviceUnit} from '../../test/service-unit';
import {CoordinatorChannel} from '../service';
import {tradeCommands} from './trade-runtime';
import {deriveKeys,newPhrase,tradeIdentity,signTrade} from "./keys";
import {sessionActorBytes} from '../protocol';
const observer='01'.repeat(32),nonce='02'.repeat(32);
test('a new take carries one persona proof and private reads wait for its reply',async()=>{
 const calls:string[]=[],keys=deriveKeys(newPhrase()),id=crypto.randomUUID(),actor=tradeIdentity(keys,id).actor;
 const channel=serviceUnit(async op=>{calls.push(op);return Response.json({nonce});}) as CoordinatorChannel;
 channel.session='first';
 const commands=tradeCommands(keys,observer,{access:async()=>channel});
 let finish!:()=>void,entered!:()=>void,read=false;
 const held=new Promise<void>(resolve=>{finish=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 channel.prepareGrant(actor);
 const preparation=commands.grant(id,async proof=>{
  assert.deepEqual(proof,{nonce,public_key:actor,signature:signTrade(sessionActorBytes(nonce,observer,actor),keys,id)});
  entered();await held;
 });
 await Promise.race([started,preparation]);
 const pending=commands.grant(id).then(()=>{read=true;});
 await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal(read,false);
 finish();await Promise.all([preparation,pending]);
 await commands.grant(id,async()=>assert.fail('a granted session already has access'));
 assert.deepEqual(calls,['challenge']);
});
test('a lost preparation reply never grants local access or replays a take',async()=>{
 const calls:string[]=[];
 const channel=serviceUnit(async op=>{
  calls.push(op);
  return op==='challenge'?Response.json({nonce}):new Response(null,{status:204});
 }) as CoordinatorChannel;
 channel.session='first';
 let attempts=0;
 await assert.rejects(channel.grant('persona',()=> 'proof',undefined,async()=>{
  attempts++;throw Error('lost preparation reply');
 }),/lost preparation reply/);
 await channel.grant('persona',()=> 'proof');
 assert.equal(attempts,1);
 assert.deepEqual(calls,['challenge','challenge','authorize']);
});
test('changing session during a successful take only repeats authorization',async()=>{
 const calls:string[]=[];
 const channel=serviceUnit(async op=>{
  calls.push(op);return op==='challenge'?Response.json({nonce}):new Response(null,{status:204});
 }) as CoordinatorChannel;
 channel.session='first';
 await channel.grant('persona',()=> 'proof',undefined,async()=>{
  calls.push('prepare');channel.session='second';
 });
 await channel.grant('persona',()=> 'proof');
 assert.deepEqual(calls,['challenge','prepare','challenge','authorize']);
});
test('observer authentication and concurrent display/financial grants share one channel owner',async()=>{
 const calls:string[]=[],keys=deriveKeys(newPhrase()),id=crypto.randomUUID(),actor=tradeIdentity(keys,id).actor;
 const channel=serviceUnit(async (op,init)=>{
  calls.push(op);
  if(op==='challenge'){
   assert.deepEqual(JSON.parse(String(init.body)),{});
   return Response.json({nonce,network:'mutinynet',coordinator:'arket-local-v1'});
  }
  return op==='authenticate'?Response.json({token:'first',session:{public_key:observer}}):new Response(null,{status:204});
 }) as CoordinatorChannel;
 channel.bindSession(observer,()=> 'fixture proof',()=>{});
 await Promise.all([channel.authenticateSession(),channel.authenticateSession()]);
 const commands=tradeCommands(keys,observer,{access:async()=>channel});
 const discard=channel.prepareGrant(actor);
 assert.ok(discard);
 assert.equal(channel.prepareGrant(actor),undefined);
 assert.deepEqual(calls,['challenge','authenticate','challenge'],'no persona before admission');
 await Promise.all([commands.grant(id),commands.grant(id),channel.grant(actor,n=>signTrade(sessionActorBytes(n,observer,actor),keys,id))]);
 discard();
 assert.equal(channel.prepareGrant(actor),undefined,'already granted');
 assert.deepEqual(calls,['challenge','authenticate','challenge','authorize']);
 console.info(JSON.stringify({fixture:'overlapping UI and financial authorization',before:{challenge:2,authorize:2},after:{challenge:1,authorize:1},financialEffects:0}));
});
for(const state of ['refused','session changed','expired','challenge failed','prefetch failed']){
 test('early challenge never signs or survives a stale approval: '+state,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const fresh='03'.repeat(32),signed:string[]=[],calls:string[]=[];
  const channel=serviceUnit(async op=>{
   calls.push(op);
   if(op==='challenge'){
    if(calls.length===1&&state.endsWith('failed'))throw Error('challenge failed');
    return Response.json({nonce:calls.length===1?nonce:fresh});
   }
   return new Response(null,{status:204});
  }) as CoordinatorChannel;
  channel.session='first';
  const discard=channel.prepareGrant('persona')!;
  if(state==='refused')discard();
  if(state==='session changed')channel.session='second';
  if(state==='expired')t.mock.timers.tick(120_000);
  if(state==='prefetch failed')await new Promise<void>(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['challenge']);
  const grant=channel.grant('persona',n=>{signed.push(n);return 'proof';});
  if(state==='challenge failed'){
   await assert.rejects(grant,/challenge failed/);
   assert.deepEqual(signed,[]);
   assert.deepEqual(calls,['challenge']);
  }else{
   await grant;
   assert.deepEqual(signed,[fresh]);
   assert.deepEqual(calls,['challenge','challenge','authorize']);
  }
  discard();
 });
}
test('held private read reauthorizes once after token replacement, without replaying effects or hiding genuine 404',async()=>{
 let token='first',release!:()=>void,entered!:()=>void,held=true;const waiting=new Promise<void>(r=>entered=r),blocked=new Promise<void>(r=>release=r),calls:string[]=[],granted=new Set<string>();
 const keys=deriveKeys(newPhrase()),id=crypto.randomUUID();
 const channel=serviceUnit(async op=>{
  calls.push(op);if(op==='challenge')return Response.json({nonce});if(op==='authorize'){granted.add(token);return new Response(null,{status:204});}
  if(op==='trade'){if(held){entered();await blocked;held=false;}return granted.has(token)?Response.json({id}):Response.json({code:'not_found',message:'Trade not found.'},{status:404});}
  throw Error('Unexpected effect');
 });Object.defineProperty(channel,'session',{get:()=>token});
 const owner=tradeCommands(keys,observer,{access:async()=>channel}),read=owner.call<{id:string}>('trade',{id});
 await waiting;token='second';release();assert.equal((await read).id,id);
 assert.deepEqual(calls,['challenge','authorize','trade','challenge','authorize','trade']);
 granted.clear();const before=calls.length;await assert.rejects(owner.call('trade',{id}),/Trade not found/);assert.deepEqual(calls.slice(before),['trade']);
});
test('a session replaced during authorization is never marked granted for its successor',async()=>{
 let token='first',release!:()=>void,entered!:()=>void,held=true;const waiting=new Promise<void>(r=>entered=r),blocked=new Promise<void>(r=>release=r),calls:string[]=[];
 const channel=serviceUnit(async op=>{calls.push(op);if(op==='challenge'){if(held){entered();await blocked;held=false;}return Response.json({nonce});}return new Response(null,{status:204});});Object.defineProperty(channel,'session',{get:()=>token});
 const work=channel.grant('persona',()=> 'proof');await waiting;token='second';release();await work;
 assert.deepEqual(calls,['challenge','challenge','authorize']);await channel.grant('persona',()=> 'proof');assert.equal(calls.length,3);
});
