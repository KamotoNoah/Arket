import {test} from "node:test";
import assert from "node:assert/strict";
import {RSABSSA} from "@cloudflare/blindrsa-ts";
import {getPublicKey} from "nostr-tools/pure";
import {decrypt,getConversationKey} from "nostr-tools/nip44";
import {hex,unhex,type Receipt} from "../protocol";
import {standingWindowState,type StandingWindowState,type StandingWindowEnvelope} from "./standing-window";

const recipient=new Uint8Array(32);recipient[31]=1;
const service=getPublicKey(recipient),actor="aa".repeat(32);
const a="00000000-0000-4000-a000-000000000001",b="00000000-0000-4000-a000-000000000002";
const open=({box,sender}:StandingWindowEnvelope)=>JSON.parse(decrypt(box,getConversationKey(recipient,sender)));
const receipt=(trade:string,standing?:Receipt["standing"]):Receipt=>({command_id:b,trade:{id:trade} as Receipt["trade"],standing});

test("overlapping admissions reuse one private key and a lost close reply recovers its original pass",async()=>{
 const suite=RSABSSA.SHA384.PSS.Randomized();
 const {publicKey,privateKey}=await suite.generateKey({modulusLength:2048,publicExponent:new Uint8Array([1,0,1])});
 const issuer=[{...await crypto.subtle.exportKey("jwk",publicKey)}];
 let saved:StandingWindowState|undefined;
 const owner=()=>standingWindowState({issuer,service:async()=>service,read:async()=>structuredClone(saved),write:async state=>{saved=structuredClone(state);}});
 let first=owner();
 const [declarationA,declarationB]=await Promise.all([first.admit(a,actor),first.admit(b,actor)]);
 assert.deepEqual(Object.keys(declarationA).sort(),["box","sender"]);
 assert.notEqual(declarationA.sender,declarationB.sender);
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
 await assert.rejects(first.complete(a,receipt(a,{count:1,signature:grant}),pending.payload),/another trade/);
 const winning=structuredClone(saved!);
 await first.failClosure(b,pending.payload);
 const competing=(await first.observe(b,actor,{count:1,revision:"3",ready:true,closed:false},open(declarationA).key))!;
 assert.notEqual(competing.payload.blinded,pending.payload.blinded);
 await assert.rejects(first.complete(b,receipt(b,{count:1,signature:grant}),competing.payload));
 await first.recoverClosure(open(declarationA).key,winning,{count:1,signature:grant});
 assert.equal((await first.checkpoint()).pass?.count,1);
 assert.equal((await first.projection()).count,1);
 const next=open(await first.admit(a,actor));
 assert.notEqual(next.key,open(declarationA).key);
 assert.equal(next.initial.count,1);
});

test("Veteran points survive retries, closing, restore and a fresh window without entering a pass",async()=>{
 const suite=RSABSSA.SHA384.PSS.Randomized();
 const {publicKey,privateKey}=await suite.generateKey({modulusLength:2048,publicExponent:new Uint8Array([1,0,1])});
 const issuer=Array(10).fill({...await crypto.subtle.exportKey("jwk",publicKey)});
 let saved:StandingWindowState|undefined;
 const owner=()=>standingWindowState({issuer,service:async()=>service,read:async()=>structuredClone(saved),write:async s=>{saved=structuredClone(s);}});
 const first=owner(),{key}=open(await first.admit(a,actor));
 const ready={count:10,extra:2,revision:"12",ready:true,closed:false};
 const claim=(await first.observe(a,actor,ready,key))!;
 assert.equal(claim.payload.standingRevision,"12");
 assert.equal(claim.payload.count,10);
 assert.ok(!("extra" in claim.payload));
 const grant={count:10,signature:hex(await suite.blindSign(privateKey,unhex(claim.payload.blinded)))};
 await first.complete(a,receipt(a,grant),claim.payload);
 assert.deepEqual(await owner().projection(),{count:12,tier:"Veteran"});
 const next=owner(),opening=open(await next.admit(b,actor));
 assert.deepEqual(Object.keys(opening.initial).sort(),["count","serial","signature"]);
 assert.equal(opening.initial.count,10);
 const start=await next.checkpoint();
 const update={...ready,ready:false,revision:"1",extra:1};
 for(const invalid of [{extra:-1},{extra:1.5},{extra:2},{count:9},{extra:Number.MAX_SAFE_INTEGER}]){
  await assert.rejects(next.observe(b,actor,{...update,...invalid},opening.key),/Invalid reputation observation/);
 }
 assert.equal((await next.projection()).count,12);
 await next.observe(b,actor,update,opening.key);
 await next.observe(b,actor,update,opening.key);
 await next.observe(b,actor,{...update,revision:"2"},opening.key); // neutral outcome
 assert.equal((await next.projection()).count,13);
 const ending=(await next.observe(b,actor,{...ready,revision:"3"},opening.key))!;
 const archived=await next.checkpoint();
 const replacement={count:10,signature:hex(await suite.blindSign(privateKey,unhex(ending.payload.blinded)))};
 saved=undefined;
 await owner().restore(start);
 await owner().recoverAdmission(start,archived,{...ready,revision:"3",ready:false});
 assert.equal((await owner().projection()).count,14);
 await owner().recoverClosure(opening.key,archived,replacement);
 assert.equal((await owner().projection()).count,14);
 const final=open(await owner().admit(a,actor));
 // Even if ten more completions followed a missed forfeiture, discard the old points.
 await owner().observe(a,actor,{...update,revision:"12",forfeited:true},final.key);
 assert.equal((await owner().projection()).count,11);
 await owner().observe(a,actor,{...update,count:0,extra:0,revision:"13",forfeited:true},final.key);
 assert.deepEqual(await owner().projection(),{count:0,tier:"New"});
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

test("a delayed zero-count receipt cannot clear a renewed offer's claim",async()=>{
 let saved:StandingWindowState|undefined;
 const owner=standingWindowState({issuer:[],service:async()=>service,read:async()=>structuredClone(saved),write:async state=>{saved=structuredClone(state);}});
 const status={count:0,revision:"1",ready:true,closed:false};
 await assert.rejects(owner.checkpoint(),/exact reputation state is missing/);
 const first=open(await owner.admit(a,actor));
 const oldClaim=(await owner.observe(a,actor,status,first.key))!;
 await owner.recoverClosure(first.key,await owner.checkpoint(),undefined);
 assert.deepEqual(await owner.checkpoint(),{});
 const next=open(await owner.admit(a,actor));
 const current=(await owner.observe(a,actor,status,next.key))!;
 await assert.rejects(owner.complete(a,receipt(a),oldClaim.payload),/another claim/);
 assert.equal((await owner.pendingClaim())?.box,current.payload.standing.box);
 await owner.complete(a,receipt(a),current.payload);
 assert.equal(await owner.pendingClaim(),undefined);
});

test("admission recovery preserves a newer local window and recognizes an already current one",async()=>{
 const secret=Array(32).fill(2),previous={window:{secret:Array(32).fill(1),opened:true,count:0}};
 let state:StandingWindowState=structuredClone(previous);
 const owner=standingWindowState({issuer:[],service:async()=>service,read:async()=>structuredClone(state),write:async next=>{state=next;}});
 const checkpoint={window:{secret,opened:false,count:0}},status={count:0,revision:"2",ready:false,closed:false};
 assert.equal(await owner.recoverAdmission(previous,checkpoint,status),true);
 const current=structuredClone(state);
 assert.equal(await owner.recoverAdmission(current,checkpoint,status),false);
 await assert.rejects(owner.recoverAdmission(previous,checkpoint,status),/changed during recovery/);
 await assert.rejects(owner.recoverAdmission(current,checkpoint,{...status,closed:true}),/receipt is missing/);
 assert.deepEqual(state,current);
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
