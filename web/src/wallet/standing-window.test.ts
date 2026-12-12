import {test} from "node:test";
import assert from "node:assert/strict";
import {RSABSSA} from "@cloudflare/blindrsa-ts";
import {getPublicKey} from "nostr-tools/pure";
import {decrypt,getConversationKey} from "nostr-tools/nip44";
import {hex,unhex,type Receipt} from "../protocol";
import {standingWindowState,type StandingWindowState,type WindowDeclaration} from "./standing-window";

const recipient=new Uint8Array(32);recipient[31]=1;
const service=getPublicKey(recipient),actor="aa".repeat(32);
const a="00000000-0000-4000-a000-000000000001",b="00000000-0000-4000-a000-000000000002";
const open=({window}:WindowDeclaration)=>JSON.parse(decrypt(window.box,getConversationKey(recipient,window.sender)));
const receipt=(trade:string,standing?:Receipt["standing"]):Receipt=>({command_id:b,trade:{id:trade} as Receipt["trade"],standing});

test("overlapping admissions reuse one private key and a lost close reply recovers its original pass",async()=>{
 const suite=RSABSSA.SHA384.PSS.Randomized();
 const {publicKey,privateKey}=await suite.generateKey({modulusLength:2048,publicExponent:new Uint8Array([1,0,1])});
 const issuer=[{...await crypto.subtle.exportKey("jwk",publicKey)}];
 let saved:StandingWindowState|undefined;
 const owner=()=>standingWindowState({issuer,service:async()=>service,read:async()=>structuredClone(saved),write:async state=>{saved=structuredClone(state);}});
 let first=owner();
 const [declarationA,declarationB]=await Promise.all([first.admit(a,actor),first.admit(b,actor)]);
 assert.notEqual(declarationA.window.sender,declarationB.window.sender);
 assert.equal(open(declarationA).key,open(declarationB).key);
 assert.equal(await first.observe(a,actor,{count:0,revision:"2",ready:false,closed:false},open(declarationA).key),undefined);
 assert.equal(open(await first.admit(b,actor)).purpose,"join");
 assert.equal(await first.observe(b,actor,{count:1,revision:"1",ready:true,closed:false},open(declarationA).key),undefined);
 assert.equal((await first.projection()).count,0,"a delayed pre-forfeiture response cannot restore standing");
 const pending=(await first.observe(b,actor,{count:1,revision:"3",ready:true,closed:false},open(declarationA).key))!;
 assert.equal(open(pending.payload.standing).purpose,"close");
 const grant=hex(await suite.blindSign(privateKey,unhex(pending.payload.blinded)));
 first=owner();
 const restored=await first.observe(b,actor,{count:1,revision:"3",ready:true,closed:true},open(declarationA).key);
 assert.deepEqual(restored,pending);
 await assert.rejects(first.complete(a,receipt(a,{count:1,signature:grant})),/another trade/);
 const winning=structuredClone(saved!);
 await first.failClosure(b,pending.payload);
 const competing=(await first.observe(b,actor,{count:1,revision:"3",ready:true,closed:false},open(declarationA).key))!;
 assert.notEqual(competing.payload.blinded,pending.payload.blinded);
 await assert.rejects(first.complete(b,receipt(b,{count:1,signature:grant})));
 await first.recoverClosure(open(declarationA).key,winning,{count:1,signature:grant});
 assert.equal((await first.projection()).count,1);
 const next=open(await first.admit(a,actor));
 assert.notEqual(next.key,open(declarationA).key);
 assert.equal(next.initial.count,1);
});

test("closure refusal leaves the active key available for the next trade",async()=>{
 let saved:StandingWindowState|undefined;
 const first=standingWindowState({issuer:[],service:async()=>service,read:async()=>structuredClone(saved),write:async state=>{saved=structuredClone(state);}});
 const original=open(await first.admit(a,actor));
 const close=(await first.observe(a,actor,{count:0,revision:"1",ready:true,closed:false},original.key))!;
 const savedClaim=(await first.pendingClaim())!;
 for(const delay of [9000,14000,19000,24000,29000]){
   await first.projection();
   assert.equal(first.retryDelay(savedClaim.box),delay);
 }
 assert.equal(first.retryDelay(savedClaim.box),undefined);
 assert.deepEqual(await first.pendingClaim(),savedClaim);
 first.resumeRetries();
 assert.equal(first.retryDelay(savedClaim.box),9000);
 await first.failClosure(a,close.payload);
 const next=open(await first.admit(b,actor));
 assert.equal(next.key,original.key);
 assert.equal(next.purpose,"join");
});

test("the outbox hands a saved claim to one bounded retry owner",async()=>{
 let saved:StandingWindowState|undefined;
 const owner=standingWindowState({issuer:[],service:async()=>service,read:async()=>structuredClone(saved),write:async state=>{saved=structuredClone(state);}});
 const original=open(await owner.admit(a,actor));
 const delays:number[]=[];
 const schedule=(box:string)=>{
   const delay=owner.retryDelay(box);
   if(delay!==undefined)delays.push(delay);
 };
 await assert.rejects(owner.retainClaim(a,async()=>{throw Error("before save");},schedule),/before save/);
 assert.deepEqual(delays,[]);
 await owner.retainClaim(a,async()=>{
   await owner.observe(a,actor,{count:0,revision:"1",ready:true,closed:false},original.key);
   throw Error("lost reply");
 },schedule);
 const pending=await owner.pendingClaim();
 for(let i=0;i<8;i++){
   await owner.projection();
   await owner.retainClaim(a,async()=>assert.fail("outbox replayed saved claim"),schedule);
 }
 assert.deepEqual(delays,[9000,14000,19000,24000,29000]);
 assert.deepEqual(await owner.pendingClaim(),pending);
});
