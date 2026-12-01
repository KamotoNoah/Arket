import {test} from 'node:test';
import assert from 'node:assert/strict';
import {serviceUnit} from '../../test/service-unit';
import {CoordinatorChannel} from '../service';
import {tradeCommands} from './trade-runtime';
import {deriveKeys,newPhrase,tradeIdentity} from './keys';
import {sessionActorBytes} from '../protocol';
import {signTrade} from './keys';
const observer='01'.repeat(32),nonce='02'.repeat(32);
test('observer authentication and concurrent display/financial grants share one channel owner',async()=>{
 const calls:string[]=[],keys=deriveKeys(newPhrase()),id=crypto.randomUUID(),actor=tradeIdentity(keys,id).actor;
 const channel=serviceUnit(async op=>{calls.push(op);return op==='challenge'?Response.json({nonce,network:'mutinynet',coordinator:'arket-local-v1'}):op==='authenticate'?Response.json({token:'first',session:{public_key:observer}}):new Response(null,{status:204});}) as CoordinatorChannel;
 channel.bindSession(observer,()=> 'fixture proof',()=>{});
 await Promise.all([channel.authenticateSession(),channel.authenticateSession()]);
 const commands=tradeCommands(keys,observer,undefined,async()=>channel);
 await Promise.all([commands.grant(id),commands.grant(id),channel.grant(actor,n=>signTrade(sessionActorBytes(n,observer,actor),keys,id))]);
 assert.deepEqual(calls,['challenge','authenticate','challenge','authorize']);
 console.info(JSON.stringify({fixture:'overlapping UI and financial authorization',before:{challenge:2,authorize:2},after:{challenge:1,authorize:1},financialEffects:0}));
});
test('held private read reauthorizes once after token replacement, without replaying effects or hiding genuine 404',async()=>{
 let token='first',release!:()=>void,entered!:()=>void,held=true;const waiting=new Promise<void>(r=>entered=r),blocked=new Promise<void>(r=>release=r),calls:string[]=[],granted=new Set<string>();
 const keys=deriveKeys(newPhrase()),id=crypto.randomUUID();
 const channel=serviceUnit(async op=>{
  calls.push(op);if(op==='challenge')return Response.json({nonce});if(op==='authorize'){granted.add(token);return new Response(null,{status:204});}
  if(op==='trade'){if(held){entered();await blocked;held=false;}return granted.has(token)?Response.json({id}):Response.json({code:'not_found',message:'Trade not found.'},{status:404});}
  throw Error('Unexpected effect');
 });Object.defineProperty(channel,'session',{get:()=>token});
 const owner=tradeCommands(keys,observer,undefined,async()=>channel),read=owner.call<{id:string}>('trade',{id});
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
