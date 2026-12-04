import {vaultDatabase} from "./vault";
import {serviceUnit} from "../../test/service-unit";
import "fake-indexeddb/auto";
import {beforeEach,test} from "node:test";
import assert from "node:assert/strict";
import {RSABSSA} from "@cloudflare/blindrsa-ts";
import {deriveKeys,newPhrase} from "./keys";
import {standingOwner} from "./standing-store";
import {getSecret,putSecrets,listSecrets,secretKeys} from "./storage";
import {commandReceipts,writeCommand,writeMember,rejectedJoin} from "../trade/storage";
import {tradeSession} from "./trade-runtime";
import {walletNetwork} from "./ark";
import {earlyCancelFixture} from "../../test/early-cancel-fixture";
import {details} from "../trade/model";
import {financialPSBT} from "./psbt";
import {coordinatorRecoveryBytes} from "./coordinator-recovery";
import {sha256} from "@noble/hashes/sha2.js";
import type {Trade} from "../protocol";

const suite=RSABSSA.SHA384.PSS.Randomized();
const pairs=await Promise.all([1,2].map(()=>suite.generateKey({modulusLength:2048,publicExponent:new Uint8Array([1,0,1])})));
const issuer=await Promise.all(pairs.map(async p=>({...await crypto.subtle.exportKey("jwk",p.publicKey)})));
const actor="a1".repeat(32);
const grant=async(p:{count:number;blinded:string})=>({standing:{count:p.count,signature:Buffer.from(await suite.blindSign(pairs[p.count-1].privateKey,new Uint8Array(Buffer.from(p.blinded,"hex")))).toString("hex")}});
const lost=async()=>{throw new Error("lost reply");};
beforeEach(async()=>{const db=await vaultDatabase();await new Promise<void>((resolve,reject)=>{const tx=db.transaction("vault","readwrite");tx.objectStore("vault").clear();tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);});db.close();});
async function setup(){
 const keys=deriveKeys(newPhrase()),owner=standingOwner(keys,keys.accountID,issuer,async()=>false);
 const trade=crypto.randomUUID();await owner.admit({trade,role:"maker"});await owner.settle({trade,role:"maker"});
 return {keys,owner,trade};
}
test("known consumed standing awaiting outcome must not be redeclared New",async()=>{
 const {owner,trade}=await setup();await owner.claim(trade,"completed",actor,grant);
 const active=crypto.randomUUID();await owner.admit({trade:active,role:"maker"});await owner.settle({trade:active,role:"maker"});
 await assert.rejects(owner.admit({trade:crypto.randomUUID(),role:"taker"}),/standing|unresolved|pending/i);
});
test("retry discovers a consumed admission even before its first replacement attempt",async()=>{
 const {keys,trade}=await setup();
 const reopened=standingOwner(keys,keys.accountID,issuer,async()=>false);
 assert.deepEqual(await reopened.pendingTrades(),[trade]);
 await assert.rejects(reopened.admit({trade:crypto.randomUUID(),role:"maker"}),{code:"standing_pending"});
 await reopened.claim(trade,"refunded",actor,async()=>{throw Error("a zero-count return earns no signature");});
 assert.deepEqual(await reopened.pendingTrades(),[]);
 assert.deepEqual(await reopened.admit({trade:crypto.randomUUID(),role:"maker"}),{new:true});
});
test("corrupt uncertain replacement must not allow new admission as New",async()=>{
 const {keys,owner,trade}=await setup();await owner.claim(trade,"completed",actor,lost).catch(()=>{});
 const name="standing:pending:"+trade,raw=(await getSecret(keys.accountID,name))!;raw[0]^=1;await putSecrets(keys.accountID,[[name,raw]],[]);
 await assert.rejects(owner.admit({trade:crypto.randomUUID(),role:"taker"}),/standing|unreadable|pending/i);
});
test("an account-scoped secret scan excludes another account's rows",async()=>{
 const a=deriveKeys(newPhrase()),b=deriveKeys(newPhrase());
 await putSecrets(a.accountID,[["standing:admit:"+crypto.randomUUID(),new Uint8Array([1,2,3])]],[]);
 assert.deepEqual(await listSecrets(b.accountID,"standing:admit:"),[]);
 assert.deepEqual(await secretKeys(b.accountID,"standing:admit:",1),[]);
});
test("corrupt current pass is not projected as New",async()=>{
 const {keys,owner,trade}=await setup();await owner.claim(trade,"completed",actor,grant);
 const raw=(await getSecret(keys.accountID,"standing:pass"))!;raw[0]^=1;await putSecrets(keys.accountID,[["standing:pass",raw]],[]);
 const result=await owner.projection().catch(()=>({error:true}));
 assert.notDeepEqual(result,{count:0,tier:"New"});
});
test("concurrent admissions cannot both reserve the same rolling pass",async()=>{
 const {owner,trade}=await setup();await owner.claim(trade,"completed",actor,grant);
 const results=await Promise.allSettled([owner.admit({trade:crypto.randomUUID(),role:"maker"}),owner.admit({trade:crypto.randomUUID(),role:"taker"})]);
 assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
});
test("accepted receipt after rejected slots remains discoverable",async()=>{
 const trade=crypto.randomUUID();
 for(let i=0;i<65;i++)await writeCommand({id:trade+":match:"+String(i).padStart(3,"0"),signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",actor,trade_id:trade,action:"match"}},status:"rejected"},()=>{});
 const receipt={command_id:"accepted"};
 await writeCommand({id:trade+":match:999",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",actor,trade_id:trade,action:"match"}},status:"done",receipt},()=>{});
 assert.deepEqual(await commandReceipts({trade,actor,action:"match"}),[receipt]);
});
test("a terminally refused take releases the saved standing admission",async()=>{
 const keys=deriveKeys(newPhrase()),trade=crypto.randomUUID();
 const match={trade,actor,action:"match"};
 const owner=standingOwner(keys,keys.accountID,issuer,async join=>{
  const scope={...match,trade:join.trade};
  if((await commandReceipts(scope)).length)return true;
  return await rejectedJoin(scope)?"rejected":false;
 });
 await owner.admit({trade,role:"taker"});
 const saved={id:trade+":match:1",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",actor,trade_id:trade,action:"match",payload:JSON.stringify({take:{}})}}};
 await writeCommand({...saved,status:"pending"},()=>{});
 const next={trade:crypto.randomUUID(),role:"taker" as const};
 await assert.rejects(owner.admit(next),{code:"standing_pending"});
 // The take owner marks the command rejected only after a proven
 // pre-dispatch refusal or an observed return of the contribution.
 await writeCommand({...saved,status:"rejected"},()=>{});
 assert.deepEqual(await owner.admit(next),{new:true});
});

test("a rejected older match cannot clear a newer uncertain admission",async()=>{
 const trade=crypto.randomUUID();
 await writeCommand({id:trade+":match:1",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",actor,trade_id:trade,action:"match"}},status:"rejected"},()=>{});
 await writeCommand({id:trade+":match:2",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",actor,trade_id:trade,action:"match"}},status:"pending"},()=>{});
 assert.equal(await rejectedJoin({trade,actor,action:"match"}),false);
});

test("overlapping claims publish one projection and retain pending-only retries",async()=>{
 const {owner,trade}=await setup();
 let release!:()=>void,entered!:()=>void,calls=0,notifications=0;
 const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 const command=async(p:{count:number;blinded:string})=>{calls++;entered();await held;return grant(p);};
 const notify=async()=>{await owner.projection();notifications++;};
 const first=owner.claim(trade,"completed",actor,command,notify);
 await started;
 assert.deepEqual(await owner.pendingTrades(),[trade]);
 const burst=Array.from({length:20},()=>owner.claim(trade,"completed",actor,command,notify));
 release();await Promise.all([first,...burst]);
 assert.equal(calls,1);assert.equal(notifications,1);
 assert.deepEqual(await owner.pendingTrades(),[]);
});

for(const maker of ["buyer","seller"] as const)for(const failure of ["lost reply","failed pass commit"] as const)
test(`independent return replaces standing across ${failure}, peer completion and reopened session: ${maker} maker`,async t=>{
 const role=maker==="buyer"?"seller":"buyer",f=await earlyCancelFixture(maker,role),keys=f[role],member=f[`${role}Member`];
 const prior=walletNetwork.arbiter;walletNetwork.arbiter=f.data.arbiter;
 const openStanding=()=>standingOwner(keys,keys.accountID,issuer,async()=>false);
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
  if(operation==="trade"){tradeReads++;return Response.json(current);}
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
  const previous=crypto.randomUUID();await standing.admit({trade:previous,role:"maker"});await standing.settle({trade:previous,role:"maker"});
  await standing.claim(previous,"completed",member.actor,grant);
  await standing.admit({trade:f.trade.id,role:"taker"});await standing.settle({trade:f.trade.id,role:"taker"});await writeMember(member);
  await session.claim(f.cancelled);assert.equal(submissions,0,"unobserved cancellation cannot restore admission");
  const originalPut=IDBObjectStore.prototype.put;
  failCommit=failure==="failed pass commit";
  t.mock.method(IDBObjectStore.prototype,"put",function(this:IDBObjectStore,value:unknown,key?:IDBValidKey){
   if(failCommit&&this.name==="vault"&&String(key).startsWith("secret:standing:pass:")){failCommit=false;this.transaction.abort();}
   return originalPut.call(this,value,key!);
  });
  await assert.rejects(session.claim(cancelled));
  t.mock.restoreAll();assert.equal(failCommit,false);
  assert.equal(accepted,1);assert.equal(submissions,2);
  assert.equal(requests[0].command.payload,requests[1].command.payload,"a refused revision keeps the same blinded request");
  await assert.rejects(standing.admit({trade:crypto.randomUUID(),role:"maker"}),{code:"standing_pending"});
  assert.equal(current.state,"refunding");
  const completed=details(current),peer=f[`${other}Member`].actor;
  completed.earlyCancellation!.returns[peer].observed=financialPSBT(completed.earlyCancellation!.returns[peer].payout.signedArkTx).id;
  current={...current,state:"refunded",revision:String(BigInt(current.revision)+1n),details:JSON.stringify(completed)};
  session.close();standing=openStanding();session=openSession();
  const beforeRetry=tradeReads,retained=failure==="lost reply"?current:undefined;
  await session.retryStanding(async()=>{},retained?id=>id===retained.id?retained:undefined:undefined);
  assert.equal(tradeReads-beforeRetry,retained?0:1,"only a cold retry needs a private read");
  assert.equal(accepted,1);assert.equal(submissions,2,"reopened recovery uses the accepted receipt, never a replacement");
  assert.equal((await standing.projection()).count,1,"cancellation preserves the existing count without increasing it");
  const declaration=await standing.admit({trade:crypto.randomUUID(),role:"maker"});
  assert.equal("count" in declaration&&declaration.count,1);
  assert.equal(current.state,"refunded");
 }finally{t.mock.restoreAll();session.close();walletNetwork.arbiter=prior;f.close();}
});
