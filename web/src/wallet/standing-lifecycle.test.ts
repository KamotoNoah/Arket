import {vaultDatabase} from "./vault";
import {serviceUnit} from "../../test/service-unit";
import {seedCommandRows} from "../../test/command-rows";
import "fake-indexeddb/auto";
import {beforeEach,test} from "node:test";
import assert from "node:assert/strict";
import {RSABSSA} from "@cloudflare/blindrsa-ts";
import {deriveKeys,newPhrase} from "./keys";
import {generateSecretKey,getPublicKey} from "nostr-tools/pure";
import {decrypt,getConversationKey} from "nostr-tools/nip44";
import type {WindowDeclaration} from "./standing-window";
import {standingOwner,type StandingOwner} from "./standing-store";
import {getSecret,putSecret} from "./storage";
import {commandReceipts,writeCommand,writeMember,pendingCommands} from "../trade/storage";
import {tradeCommands,tradeSession} from "./trade-runtime";
import {walletNetwork} from "./ark";
import {earlyCancelFixture} from "../../test/early-cancel-fixture";
import {withdrawalCryptoFixture} from "../../test/trade-fixture";
import {details} from "../trade/model";
import {financialPSBT} from "./psbt";
import {coordinatorRecoveryBytes} from "./coordinator-recovery";
import {sha256} from "@noble/hashes/sha2.js";
import type {Receipt,Trade} from "../protocol";

const suite=RSABSSA.SHA384.PSS.Randomized();
const pairs=await Promise.all([1,2].map(()=>suite.generateKey({modulusLength:2048,publicExponent:new Uint8Array([1,0,1])})));
const issuer=await Promise.all(pairs.map(async p=>({...await crypto.subtle.exportKey("jwk",p.publicKey)})));
const actor="a1".repeat(32);
const grant=async(p:{count:number;blinded:string})=>({standing:{count:p.count,signature:Buffer.from(await suite.blindSign(pairs[p.count-1].privateKey,new Uint8Array(Buffer.from(p.blinded,"hex")))).toString("hex")}});
beforeEach(async()=>{const db=await vaultDatabase();await new Promise<void>((resolve,reject)=>{const tx=db.transaction("vault","readwrite");tx.objectStore("vault").clear();tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);});db.close();});
const recipient=generateSecretKey();
const service=async()=>getPublicKey(recipient);
const open=({window}:WindowDeclaration)=>JSON.parse(decrypt(window.box,getConversationKey(recipient,window.sender)));
const ownerFor=(keys:ReturnType<typeof deriveKeys>,list=issuer)=>standingOwner(keys,list,{service,current:()=>{}});
const ready={ready:true,closed:false,count:1,revision:"2"};
const name="standing:window";

async function setup(){
 const keys=deriveKeys(newPhrase()),owner=ownerFor(keys),trade=crypto.randomUUID();
 const {key,initial}=open(await owner.admit(trade,actor));
 assert.deepEqual(initial,{new:true});
 return {keys,owner,trade,key};
}
async function award(owner:StandingOwner,trade:string,key:string,person=actor){
 const claim=(await owner.observe(trade,person,ready,key))!;
 const receipt:Receipt={command_id:crypto.randomUUID(),trade:{id:trade} as Trade,...await grant(claim.payload)};
 await owner.complete(trade,receipt,claim.payload);
}

test("encrypted pass reopens once and overlapping admissions share a private window",async()=>{
 const {keys,owner,trade,key}=await setup();
 await award(owner,trade,key);
 const raw=(await getSecret(keys.accountID,name))!;
 const reopened=ownerFor(keys);
 const first=crypto.randomUUID(),other=crypto.randomUUID();
 const [a,b]=await Promise.all([reopened.admit(first,actor),reopened.admit(other,actor)]);
 const next=open(a);
 assert.equal(next.initial.count,1);
 assert.equal(Buffer.from(raw).includes(next.initial.serial),false);
 assert.equal(Buffer.from(raw).includes(next.initial.signature),false);
 assert.notEqual(next.key,key);
 assert.notEqual(a.window.sender,b.window.sender);
 assert.equal(open(b).key,next.key);
 assert.equal(open(b).initial.serial,next.initial.serial);
 await reopened.observe(first,actor,{...ready,ready:false},next.key);
 const join=open(await ownerFor(keys).admit(other,actor));
 assert.equal(join.purpose,"join");assert.equal(join.key,next.key);
 assert.equal(join.initial,undefined,"a consumed pass stays private");
 assert.equal((await reopened.checkpoint()).pass,undefined);
});

test("a pending replacement survives reopening with exactly the first blinded payload",async()=>{
 const {keys,owner,trade,key}=await setup();
 const original=(await owner.observe(trade,actor,ready,key))!;
 const raw=(await getSecret(keys.accountID,name))!;
 assert.equal(Buffer.from(raw).includes(original.payload.blinded),false);
 const reopened=ownerFor(keys);
 assert.deepEqual(await reopened.pendingClaim(),{trade,box:original.payload.standing.window.box});
 await assert.rejects(reopened.admit(crypto.randomUUID(),actor),{code:"standing_pending"});
 const saved=(await reopened.observe(trade,actor,ready,key))!;
 assert.deepEqual(saved,original);
 const receipt={command_id:crypto.randomUUID(),trade:{id:trade} as Trade,...await grant(original.payload)};
 await reopened.complete(trade,receipt,saved.payload);
 assert.equal(await reopened.pendingClaim(),undefined);
 const next=open(await ownerFor(keys).admit(crypto.randomUUID(),actor));
 assert.equal(next.initial.count,1);
 await assert.rejects(reopened.complete(trade,receipt,saved.payload),/another trade/);
 assert.equal(open(await reopened.admit(crypto.randomUUID(),actor)).key,next.key);
});

for(const stage of ["active","pending","pass"])
test("corrupt "+stage+" reputation data blocks admission and remains recoverable",async()=>{
 const {keys,owner,trade,key}=await setup();
 if(stage==="pass")await award(owner,trade,key);
 if(stage==="pending")await owner.observe(trade,actor,ready,key);
 const raw=(await getSecret(keys.accountID,name))!;
 const corrupt=raw.slice();corrupt[corrupt.length-1]^=1;
 await putSecret(keys.accountID,name,corrupt);
 const reopened=ownerFor(keys);
 await assert.rejects(reopened.projection(),/saved reputation/);
 await assert.rejects(reopened.admit(crypto.randomUUID(),actor),/saved reputation/);
 await assert.rejects(reopened.observe(trade,actor,ready,key),/saved reputation/);
 assert.deepEqual(await getSecret(keys.accountID,name),corrupt);
 await putSecret(keys.accountID,name,raw);
 assert.equal((await reopened.projection()).count,stage==="active"?0:1);
});

test("reputation ciphertext is bound to both the wallet and the issuer key order",async()=>{
 const {keys,owner,trade,key}=await setup(),other=deriveKeys(newPhrase());
 await award(owner,trade,key);
 const raw=(await getSecret(keys.accountID,name))!;
 assert.equal(await getSecret(other.accountID,name),undefined);
 await putSecret(other.accountID,name,raw);
 await assert.rejects(ownerFor(other).admit(trade,actor),/saved reputation/);
 await assert.rejects(ownerFor(keys,[...issuer].reverse()).projection(),/saved reputation/);
 assert.equal((await ownerFor(keys).projection()).count,1);
});

test("a locked session cannot overwrite a pending replacement during encryption",async t=>{
 const {keys,owner,trade,key}=await setup();
 const pending=(await owner.observe(trade,actor,ready,key))!;
 const before=await getSecret(keys.accountID,name);
 let unlocked=true;
 const reopened=standingOwner(keys,issuer,{service,current:()=>{if(!unlocked)throw Error("session changed");}});
 const encrypt=crypto.subtle.encrypt.bind(crypto.subtle);
 t.mock.method(crypto.subtle,"encrypt",async(...args:Parameters<typeof encrypt>)=>{
  const sealed=await encrypt(...args);unlocked=false;return sealed;
 });
 const receipt={command_id:crypto.randomUUID(),trade:{id:trade} as Trade,...await grant(pending.payload)};
 await assert.rejects(reopened.complete(trade,receipt,pending.payload),/session changed/);
 assert.deepEqual(await getSecret(keys.accountID,name),before);
 assert.equal((await owner.pendingClaim())?.trade,trade);
});

test("an unaccepted admission can be retried without losing the current pass",async()=>{
 const {keys,owner,trade,key}=await setup();
 await award(owner,trade,key);
 const attempted=open(await owner.admit(crypto.randomUUID(),actor));
 const retry=open(await ownerFor(keys).admit(crypto.randomUUID(),actor));
 assert.equal(retry.key,attempted.key);
 assert.equal(retry.initial.count,1);
 assert.deepEqual(retry.initial,attempted.initial);
});

test("accepted receipt after rejected slots remains discoverable",async()=>{
 const trade=crypto.randomUUID();
 for(let i=0;i<65;i++)await writeCommand({id:trade+":match:"+String(i).padStart(3,"0"),signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",actor,trade_id:trade,action:"match"}},status:"rejected"},()=>{});
 const receipt={command_id:"accepted"};
 await seedCommandRows([{id:trade+":match:999",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",actor,trade_id:trade,action:"match"}},status:"done",receipt}]);
 assert.deepEqual(await commandReceipts({trade,actor,action:"match"}),[receipt]);
});
test("a rejected older match cannot clear a newer uncertain admission",async()=>{
 const trade=crypto.randomUUID();
 await writeCommand({id:trade+":match:1",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",actor,trade_id:trade,action:"match"}},status:"rejected"},()=>{});
 await writeCommand({id:trade+":match:2",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",actor,trade_id:trade,action:"match"}},status:"pending"},()=>{});
 const ids=[];
 for await(const row of pendingCommands<{id:string}>({trade,actor,action:"match"}))ids.push(row.id);
 assert.deepEqual(ids,[trade+":match:2"]);
});

test("immediate relisting and background collection share one withdrawal receipt",async()=>{
 const f=await withdrawalCryptoFixture(),prior=walletNetwork.arbiter;
 const trade:Trade={...f.trade,state:"withdrawn",revision:"7"};
 const standing=ownerFor(f.maker);
 let release!:()=>void,entered!:()=>void,statusReads=0,commands=0;
 const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  const signed=JSON.parse(options.body as string);
  if(operation==="trade"){
   assert.equal(signed.standing_actor,f.member.actor);
   statusReads++;return Response.json({...ready,count:0});
  }
  assert.equal(operation,"command");assert.equal(signed.command.action,"standing");
  commands++;entered();await held;
  const signature=Buffer.from(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery)))).toString("hex");
  return Response.json({command_id:signed.command.command_id,trade},{headers:{"Arket-Recovery-Receipt":signature}});
 });
 walletNetwork.arbiter=f.data.arbiter;
 const session=tradeSession({keys:f.maker,connection:{wallet:f.wallet},journal:{operations:new Map()},standing,access:async()=>channel,sessionActor:"01".repeat(32)} as unknown as Parameters<typeof tradeSession>[0]);
 try{
  await writeMember(f.member);await standing.admit(trade.id,f.member.actor);
  const first=session.claim(trade);
  await Promise.race([first,started]);
  assert.equal((await standing.pendingClaim())?.trade,trade.id);
  const burst=Array.from({length:20},()=>session.claim({...trade,revision:"8"}));
  const retry=session.retryStanding(trade.id,trade);
  release();await Promise.all([first,retry,...burst]);
  assert.equal(statusReads,1);assert.equal(commands,1);
  assert.equal(await standing.pendingClaim(),undefined);
  assert.deepEqual(open(await standing.admit(trade.id,f.member.actor)).initial,{new:true});
 }finally{release();session.close();f.close();walletNetwork.arbiter=prior;}
});

for(const lostReply of [false,true])
test(`a renewed offer closes its own standing window after a ${lostReply?"lost":"saved"} previous receipt`,async()=>{
 const f=await withdrawalCryptoFixture(),prior=walletNetwork.arbiter;
 const original:Trade={...f.trade,state:"withdrawn",revision:"7"};
 const generation=crypto.randomUUID();
 const renewed={...original,revision:"14",details:JSON.stringify({...f.data,generation})};
 const receipts=new Map<string,Response>();
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  const signed=JSON.parse(options.body as string),id=signed.command.command_id;
  if(operation==="receipt")return receipts.get(id)?.clone()??Response.json({code:"not_found"},{status:404});
  assert.equal(operation,"command");assert.equal(signed.command.action,"standing");
  const trade=signed.recovery.generation===generation?renewed:original;
  const signature=Buffer.from(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery)))).toString("hex");
  const response=Response.json({command_id:id,trade},{headers:{"Arket-Recovery-Receipt":signature}});
  receipts.set(id,response);
  if(lostReply&&trade===original)throw Error("Closure reply lost");
  return response.clone();
 });
 const close=(trade:Trade)=>{
  const payload={count:0,blinded:"",standing:{window:{sender:"61".repeat(32),box:details(trade).generation}}};
  return tradeCommands(f.maker,"01".repeat(32),undefined,async()=>channel,undefined,async()=>({
   window:{secret:Array(32).fill(1),count:0,opened:true,closing:{trade:trade.id,payload}},
  })).command(trade,"standing",payload);
 };
 try{
  walletNetwork.arbiter=f.data.arbiter;await writeMember(f.member);
  if(lostReply)await assert.rejects(close(original),/Closure reply lost/);
  else await close(original);
  // A status read can recover the pass while the old command remains pending.
  await writeMember({...f.member,generation});
  const next=await close(renewed);
  assert.equal(details(next.trade).generation,generation);
  assert.equal((await close(renewed)).command_id,next.command_id);
  assert.equal(details((await close(original)).trade).generation,f.member.generation);
  assert.equal(receipts.size,2);
 }finally{f.close();walletNetwork.arbiter=prior;}
});

for(const maker of ["buyer","seller"] as const)for(const failure of ["lost reply","failed pass commit"] as const)
test(`independent return replaces standing across ${failure}, peer completion and reopened session: ${maker} maker`,async t=>{
 const role=maker==="buyer"?"seller":"buyer",f=await earlyCancelFixture(maker,role),keys=f[role],member=f[`${role}Member`];
 const prior=walletNetwork.arbiter;walletNetwork.arbiter=f.data.arbiter;
 const openStanding=()=>ownerFor(keys);
 let standing=openStanding(),accepted=0,submissions=0,tradeReads=0,receipt:Response|undefined,acceptedID="",failCommit=false;
 const requests:{command:{command_id:string;expected_revision:string;payload:string}}[]=[];
 const cancelled=structuredClone(f.cancelled),d=details(cancelled);
 d.earlyCancellation!.returns[member.actor].observed=financialPSBT(d.earlyCancellation!.returns[member.actor].payout.signedArkTx).id;
 cancelled.details=JSON.stringify(d);
 const other=role==="buyer"?"seller":"buyer";
 let current:Trade=await f.approve(cancelled,other,f.proposal(cancelled,other));
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="trade"){
   if(JSON.parse(options.body as string).standing_actor)return Response.json(ready);
   tradeReads++;return Response.json(current);
  }
  if(operation==="receipt")return JSON.parse(options.body as string).command.command_id===acceptedID&&receipt?receipt.clone():Response.json({code:"not_found"},{status:404});
  assert.equal(operation,"command");
  const signed=JSON.parse(options.body as string);requests.push(signed);submissions++;
  assert.equal(signed.command.action,"standing","recovery must not replay a financial effect");
  if(signed.command.expected_revision!==current.revision)return Response.json({code:"revision_changed",message:"Peer return advanced the revision."},{status:409});
  if(accepted)return Response.json({code:"standing_issued",message:"The original command already issued this replacement."},{status:409});
  const result=await grant(JSON.parse(signed.command.payload));accepted++;
  acceptedID=signed.command.command_id;
  const signature=Buffer.from(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery)))).toString("hex");
  receipt=Response.json({command_id:signed.command.command_id,trade:current,...result},{headers:{"Arket-Recovery-Receipt":signature}});
  if(failure==="lost reply")throw Error("Accepted standing reply lost");
  return receipt.clone();
 });
 const openSession=()=>tradeSession({keys,connection:{wallet:f.wallet},journal:{operations:new Map()},standing,access:async()=>channel,sessionActor:"01".repeat(32)} as unknown as Parameters<typeof tradeSession>[0]);
 let session=openSession();
 try{
  const previous=crypto.randomUUID(),initial=open(await standing.admit(previous,member.actor));
  await award(standing,previous,initial.key,member.actor);
  await standing.admit(f.trade.id,member.actor);await writeMember(member);
  await session.claim(f.cancelled);assert.equal(submissions,0,"unobserved cancellation cannot restore admission");
  const originalPut=IDBObjectStore.prototype.put;
  failCommit=failure==="failed pass commit";
  t.mock.method(IDBObjectStore.prototype,"put",function(this:IDBObjectStore,value:unknown,key?:IDBValidKey){
   if(failCommit&&accepted===1&&this.name==="vault"&&String(key)==="secret:standing:window:"+keys.accountID){failCommit=false;this.transaction.abort();}
   return originalPut.call(this,value,key!);
  });
  await assert.rejects(session.claim(cancelled));
  t.mock.restoreAll();assert.equal(failCommit,false);
  assert.equal(accepted,1);assert.equal(submissions,2);
  assert.equal(requests[0].command.payload,requests[1].command.payload,"a refused revision keeps the same blinded request");
  await assert.rejects(standing.admit(crypto.randomUUID(),member.actor),{code:"standing_pending"});
  assert.equal(current.state,"refunding");
  const completed=details(current),peer=f[`${other}Member`].actor;
  completed.earlyCancellation!.returns[peer].observed=financialPSBT(completed.earlyCancellation!.returns[peer].payout.signedArkTx).id;
  current={...current,state:"refunded",revision:String(BigInt(current.revision)+1n),details:JSON.stringify(completed)};
  session.close();standing=openStanding();session=openSession();
  const beforeRetry=tradeReads,retained=failure==="lost reply"?current:undefined;
  await session.retryStanding(f.trade.id,retained);
  assert.equal(tradeReads-beforeRetry,retained?0:1,"only a cold retry needs a private read");
  assert.equal(accepted,1);assert.equal(submissions,2,"reopened recovery uses the accepted receipt, never a replacement");
  assert.equal((await standing.projection()).count,1,"cancellation preserves the existing count without increasing it");
  const declaration=await standing.admit(crypto.randomUUID(),member.actor);
  assert.equal(open(declaration).initial.count,1);
  assert.equal(current.state,"refunded");
 }finally{t.mock.restoreAll();session.close();walletNetwork.arbiter=prior;f.close();}
});
