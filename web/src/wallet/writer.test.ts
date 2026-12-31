import "fake-indexeddb/auto";
import {serviceUnit} from "../../test/service-unit";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { writerBytes, WriterSession } from "./writer";
import { deriveKeys,newPhrase,tradeActor,type WalletKeys } from "./keys";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { coordinatorRecoveryBytes } from "./coordinator-recovery";
import {queueRecovery,saveRecovery,recoveryRecord} from "./recovery-store";
import { hex } from "../protocol";
import {FinancialPending,ProviderConfirmationRequired,WalletRefusal} from "./types";
import {serviceTiming,timings} from "./timings";
const request={signedArkTx:"fixture",checkpointTxs:["fixture"]};
const vector = JSON.parse(
  readFileSync(new URL("../../../api/vectors.json", import.meta.url), "utf8"),
).writer;
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
async function entered(read:()=>boolean){for(let i=0;i<100&&!read();i++)await new Promise(resolve=>setTimeout(resolve,0));assert.ok(read(),"the controlled request entered the transport");}
let serviceReply:typeof fetch=async()=>{throw new Error("Unexpected service call.");};
const signer=schnorr.utils.randomSecretKey();
function tradeScope(keys:WalletKeys) {
  const trade_id=crypto.randomUUID();
  return {trade_id,generation:crypto.randomUUID(),actor:tradeActor(keys,trade_id),authority:hex(schnorr.getPublicKey(signer))};
}
function savedTrade(scope:ReturnType<typeof tradeScope>,observed=true){
  const submit={stage:"submit",protocol:"arket.market.v1",request,payment:{member:{id:scope.trade_id,generation:scope.generation}}};
  const stages=new Map<string,unknown>([["submit",submit]]);
  if(observed)stages.set("observed",{stage:"observed",arkTxid:"saved"});
  return {operations:new Map([["saved",{id:"saved",stages}]]),
    saved:async(id:string,stage:string)=>id==="saved"?stages.get(stage):undefined,invalidateFinalize(){}} as unknown as import("./financial").FinancialJournal;
}
const finalRequest={arkTxid:"01".repeat(32),finalCheckpointTxs:["fixture"]};
const savedPhase=(keys:WalletKeys,id="01".repeat(32),stage:"submit"|"finalize"="submit")=>
  queueRecovery(keys.accountID,keys.recovery,`financial:${id}:${stage}`,{stage,protocol:"arket.market.v1",request:stage==="submit"?request:finalRequest},true);
const access=async()=>serviceUnit(async(op,options)=>{
  const response=await serviceReply(op,options);
  if(op==="execute"&&response.ok) {
    const {recovery}=JSON.parse(options.body as string);
    response.headers.set("Arket-Recovery-Receipt",hex(schnorr.sign(sha256(coordinatorRecoveryBytes(recovery)),signer)));
  }
  return response;
});
const session=(keys:WalletKeys,options:ConstructorParameters<typeof WriterSession>[1]={})=>
  new WriterSession(keys,{...options,access});

test("saved timing receipts count original SDK work once, distinguish recovery and retain each transport wait",()=>{
  const before={...timings},receipt=crypto.randomUUID();
  const response={timing:{sdkMs:123,sdkPreflightMs:7,coordinatorMs:5,inputGuardMs:0.4,writerLockMs:1.2,coordinatorDBQueueMs:0.2},timingReceipt:receipt};
  serviceTiming(response,150);serviceTiming(response,7);
  assert.equal(timings.sdkMs-before.sdkMs,123);assert.equal(timings.coordinatorMs-before.coordinatorMs,5);
  assert.equal(timings.coordinatorWaitMs-before.coordinatorWaitMs,157);
  assert.equal(timings.sdkPreflightMs-before.sdkPreflightMs,7);
  assert.equal(timings.inputGuardMs-before.inputGuardMs,0.4); // A subset; never added again to coordinator time.
  assert.equal(timings.writerLockMs-before.writerLockMs,1.2);assert.equal(timings.coordinatorDBQueueMs-before.coordinatorDBQueueMs,0.2);
  assert.equal(timings.sdkPreparationMs-before.sdkPreparationMs,0);
  serviceTiming({timing:{sdkMs:80,coordinatorMs:3},timingReceipt:crypto.randomUUID(),replayed:true},9);
  assert.equal(timings.sdkMs-before.sdkMs,203);assert.equal(timings.replayedSDKMs-before.replayedSDKMs,80);
  serviceTiming({unknownTiming:true},4);
  assert.equal(timings.missingSDKTimings-before.missingSDKTimings,1);
});
test("shared writer bytes bind wallet, device, fence, exact digest and dispatch phase", () => {
  const bytes = writerBytes(vector.command);
  assert.equal(new TextDecoder().decode(bytes), vector.utf8);
  assert.ok(ed25519.verify(unhex(vector.actor_signature),bytes,unhex(vector.command.scope.actor)));
  assert.ok(!ed25519.verify(unhex(vector.actor_signature),writerBytes({...vector.command,scope:undefined}),unhex(vector.command.scope.actor)));
  assert.ok(
    ed25519.verify(
      unhex(vector.coordination_signature),
      bytes,
      unhex(vector.command.key),
    ),
  );
  assert.ok(
    ed25519.verify(
      unhex(vector.device_signature),
      bytes,
      unhex(vector.command.device),
    ),
  );
  assert.ok(
    !ed25519.verify(
      unhex(vector.device_signature),
      writerBytes({ ...vector.command, expected_fence: "18" }),
      unhex(vector.command.device),
    ),
  );
  assert.ok(
    !ed25519.verify(
      unhex(vector.coordination_signature),
      writerBytes({ ...vector.command, action: "resume" }),
      unhex(vector.command.key),
    ),
  );
});

test("dispatch requires trade authority and a saved phase before transport",async()=>{
  const keys=deriveKeys(newPhrase()),account=session(keys),trade=session(keys,{scope:tradeScope(keys)});
  try{
    const saved=await savedPhase(keys);
    assert.throws(()=>account.execute("7","01".repeat(32),"submit",request,saved),/bind its authority/);
    assert.throws(()=>trade.execute("7","01".repeat(32),"submit",request,undefined),/exact trade phase/);
  }finally{account.close();trade.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("submit and finalize dispatch preparation each need one coordinator wait", async () => {
  const keys=deriveKeys(newPhrase());
  const client=session(keys,{scope:tradeScope(keys)});
  const fetchOriginal=serviceReply;
  const actions:string[]=[];
  let respond!: () => void;
  serviceReply=(_url,options) => {
    const {authorization:{command},payload}=JSON.parse(options!.body as string);
    actions.push(command.action);
    assert.equal(command.expected_fence,"7");
    assert.deepEqual(JSON.parse(payload),command.phase==="submit"?request:finalRequest);
    return new Promise(resolve => { respond=() => resolve(Response.json(command.phase==="submit"?{arkTxid:command.operation_id}:{})); });
  };
  try {
    for (const phase of ["submit","finalize"] as const) {
      const id="01".repeat(32),bundle=await savedPhase(keys,id,phase);
      const executing=phase==="submit"?client.execute("7",id,phase,request,bundle):client.execute("7",id,phase,finalRequest,bundle);
      await entered(()=>actions.length===(phase==="submit"?1:2));
      assert.equal(actions.length,phase==="submit"?1:2);
      respond();
      const result=await executing;
      if(phase==="submit")assert.equal(result?.arkTxid,id);
    }
    assert.deepEqual(actions,["dispatch","dispatch"]);
    console.info(JSON.stringify({ fixture:"writer dispatch preparation",phases:2,
      coordinatorRequests:actions.length,sequentialCoordinatorWaits:2,statusRequests:0 }));
  } finally { serviceReply=fetchOriginal;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0); }
});

test("reloading an already-cleared exact effect does not issue another reconciliation",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply,scope=tradeScope(keys);
  const journal=savedTrade(scope),writer=session(keys,{scope,journal:()=>journal});
  const actions:string[]=[];
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);actions.push(command.action);
    return Response.json({fence:"7",device:command.device,expires_at:"",active_operation:""});
  };
  try{
    writer.reconcile();await writer.waitReconcile();
    assert.deepEqual(actions,["status"]);
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("interrupted atomic dispatch preparation retries identical signed bytes", async () => {
  const keys=deriveKeys(newPhrase());
  const client=session(keys,{scope:tradeScope(keys)});
  const fetchOriginal=serviceReply;
  const requests:string[]=[];
  serviceReply=async (_url,options) => {
    requests.push(options!.body as string);
    if (requests.length===1) throw new Error("fixture lost reply after commit");
    const {authorization:{command}}=JSON.parse(requests[1]);
    return Response.json({fence:"7",device:command.device,expires_at:"",active_operation:command.operation_id});
  };
  try {
    let reads=0;
    const observed={...request,get signedArkTx(){reads++;return request.signedArkTx;}};
    await client.execute("7","01".repeat(32),"submit",observed,await savedPhase(keys));
    const {authorization,recovery,payload}=JSON.parse(requests[0]);
    assert.equal(payload,JSON.stringify(request));
    assert.equal(authorization.command.digest,hex(sha256(new TextEncoder().encode(payload))));
    assert.equal(recovery.request_digest,authorization.command.digest);
    assert.equal(reads,1,"approval and recovery must use the same serialized payload");
    assert.equal(requests.length,2);
    assert.equal(requests[0],requests[1]);
    assert.equal(JSON.parse(requests[0]).authorization.command.action,"dispatch");
  } finally { serviceReply=fetchOriginal;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0); }
});

test("a transport retry cannot make its first preimage disclosure after the deadline",async()=>{
  const keys=deriveKeys(newPhrase()),client=session(keys,{scope:tradeScope(keys)}),original=serviceReply;
  let deadlineCrossed=false,requests=0,guards=0;
  serviceReply=async()=>{requests++;deadlineCrossed=true;throw new Error("fixture request never reached the server");};
  try{
    await assert.rejects(client.execute("7","01".repeat(32),"submit",request,await savedPhase(keys),()=>{
      guards++;if(deadlineCrossed)throw new Error("fixture preimage deadline");
    }),/preimage deadline/);
    assert.equal(guards,2);assert.equal(requests,1,"no second P-bearing fetch starts");
  }finally{serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("stale dispatch preparation never refreshes the fence or claims authority automatically", async () => {
  const keys=deriveKeys(newPhrase());
  const client=session(keys,{scope:tradeScope(keys)});
  const fetchOriginal=serviceReply;
  let requests=0;
  serviceReply=async () => {
    requests++;
    return Response.json({code:"writer_stale",message:"Financial authority belongs to another device or fence."},{status:409});
  };
  try {
    await assert.rejects(client.execute("7","01".repeat(32),"submit",request,await savedPhase(keys)),/another device or fence/);
    assert.equal(requests,1);
  } finally { serviceReply=fetchOriginal;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0); }
});


test("writer session ignores a delayed response after close and never publishes into its replacement",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply;
  let release!:(value:Response)=>void,published=0;
  serviceReply=()=>new Promise(resolve=>{release=resolve;});
  const writer=session(keys,{publish(){published++;}});
  try{
    const pending=writer.status(),rejected=assert.rejects(pending,/session changed/);
    await entered(()=>typeof release==="function");writer.close();release(Response.json({fence:"7",device:"old",expires_at:"",active_operation:""}));
    await rejected;assert.equal(published,0);
    await assert.rejects(writer.status(),/session changed/);
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("writer lease owns one expiry notification and retains the active fence",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const keys=deriveKeys(newPhrase()),original=serviceReply;
  let expired=0,view:import("./types").WalletState["writer"];
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    return Response.json({device:command.device,fence:"7",expires_at:new Date(2000).toISOString(),active_operation:"saved"});
  };
  const writer=session(keys,{scope:tradeScope(keys),publish(value){view=value;if(value?.leaseExpired)expired++;}});
  try{
    await writer.status();assert.equal(view?.leaseExpired,false);
    t.mock.timers.tick(1000);writer.checkLease();
    assert.equal(expired,1);assert.equal(view?.leaseExpired,true);assert.equal(view?.operationID,"saved");assert.equal(view?.owned,true);
    writer.close();t.mock.timers.tick(5000);assert.equal(expired,1);
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("writer reconciliation coalesces hints and rejects a journal replaced during saved-record loading",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply,actions:string[]=[];
  let enter!:()=>void,release!:()=>void;
  const entered=new Promise<void>(r=>{enter=r;}),held=new Promise<void>(r=>{release=r;});
  const scope=tradeScope(keys),old=savedTrade(scope),saved=old.saved.bind(old);
  old.saved=async(...args)=>{enter();await held;return saved(...args);};
  let journal:typeof old|undefined=old;
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);actions.push(command.action);
    return Response.json({device:command.device,fence:"7",expires_at:"",active_operation:"saved"});
  };
  const writer=session(keys,{scope,journal:()=>journal});
  try{
    writer.reconcile();await entered;writer.reconcile();writer.reconcile();
    journal=undefined;release();await writer.waitReconcile();
    assert.deepEqual(actions,["status"],"old record must not dispatch coordinator completion after audit replacement");
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("closing a writer during a lost dispatch reply forbids its transport retry",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply;
  let reject!:(error:Error)=>void,calls=0;
  serviceReply=()=>{calls++;return new Promise((_resolve,failed)=>{reject=failed;});};
  const writer=session(keys,{scope:tradeScope(keys)});
  try{
    const pending=writer.execute("7","01".repeat(32),"submit",request,await savedPhase(keys));
    const failed=assert.rejects(pending,/session changed/);
    await entered(()=>typeof reject==="function");writer.close();reject(new TypeError("lost reply"));await failed;
    assert.equal(calls,1,"uncertain effect stays retained; a closed session cannot retransmit");
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("another device completing during reconciliation refreshes the stale active-fence view without another effect",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply,actions:string[]=[];
  let view:import("./types").WalletState["writer"];
  const scope=tradeScope(keys),journal=savedTrade(scope);
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);actions.push(command.action);
    if(command.action==="reconcile")return Response.json({code:"writer_stale",message:"The active operation or writer fence changed."},{status:409});
    return Response.json({device:command.device,fence:"7",expires_at:"",active_operation:actions.length===1?"saved":""});
  };
  const writer=session(keys,{scope,journal:()=>journal,publish:next=>{view=next;}});
  try{
    writer.reconcile();await writer.waitReconcile();
    assert.equal(view?.operationID,undefined);
    assert.deepEqual(actions,["status","reconcile","status"]);
    writer.reconcile();assert.equal(actions.length,3,"completed operations need no further observations");
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("a held idle status cannot erase a newer same-fence unresolved operation",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply;
  let release!:(response:Response)=>void,entered!:()=>void,view:import("./types").WalletState["writer"];
  const started=new Promise<void>(resolve=>{entered=resolve;});let calls=0;
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    const result={device:command.device,fence:"7",expires_at:new Date(Date.now()+60000).toISOString(),active_operation:""};
    if(++calls===1){entered();return new Promise(resolve=>{release=resolve;});}
    return Response.json({...result,active_operation:"retained"});
  };
  const writer=session(keys,{scope:tradeScope(keys),publish:next=>{view=next;}});
  try{
    const idle=writer.status();await started;await writer.status();
    assert.equal(view?.operationID,"retained");
    release(Response.json({device:"",fence:"7",expires_at:"",active_operation:""}));
    await idle;assert.equal(view?.operationID,"retained");assert.equal(view?.owned,true);
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

for(const competing of [false,true])test(`a committed claim outranks an earlier snapshot, preserving a competing newer fence: ${competing}`,async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply;
  let release!:(reply:Response)=>void,entered!:()=>void,device="",view:import("./types").WalletState["writer"];
  const started=new Promise<void>(resolve=>{entered=resolve;}),actions:string[]=[];
  const expires_at=new Date(Date.now()+60000).toISOString();
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);actions.push(command.action);
    if(command.action==="claim"){device=command.device;entered();return new Promise(resolve=>{release=resolve;});}
    // This later-started lookup observes the coordinator before claim commits.
    return Response.json({device:competing?"other":"",fence:competing?"2":"0",expires_at:competing?expires_at:"",active_operation:""});
  };
  const writer=session(keys,{scope:tradeScope(keys),publish:next=>{view=next;}});
  try{
    const claiming=writer.command("claim","0");await started;await writer.status();
    release(Response.json({device,fence:"1",expires_at,active_operation:""}));await claiming;
    assert.equal(view?.fence,competing?"2":"1");
    assert.equal(writer.dispatchFence(),competing?undefined:"1");
    assert.deepEqual(actions,["claim","status"],"no extra claim or financial effect");
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("writer status stays bound to its phrase-derived account on the same coordinator",async()=>{
  const first=deriveKeys(newPhrase()),second=deriveKeys(newPhrase()),original=serviceReply;
  const views:import("./types").WalletState["writer"][]=[];
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    assert.ok([first.coordinationPublicKey,second.coordinationPublicKey].includes(command.key));
    return Response.json({device:command.device,fence:"9",expires_at:new Date(Date.now()+60000).toISOString(),
      active_operation:command.key===second.coordinationPublicKey?"other-trade":""});
  };
  const a=session(first,{scope:tradeScope(first),publish:next=>{views[0]=next;}});
  const b=session(second,{scope:tradeScope(second),publish:next=>{views[1]=next;}});
  try{
    await a.status();await b.status();
    assert.equal(views[0]?.operationID,undefined);
    assert.equal(views[1]?.operationID,"other-trade");
  }finally{a.close();b.close();serviceReply=original;for(const keys of [first,second]){keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}}
});

test("SDK submission receipt keeps spending fenced through local observation and delayed idle status",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply;
  let view:import("./types").WalletState["writer"],release!:()=>void,held=false;
  serviceReply=async(_url,options)=>{
    const data=JSON.parse(options!.body as string),command=data.command??data.authorization.command;
    if(data.payload)return Response.json({arkTxid:command.operation_id});
    const state={device:command.device,fence:"7",expires_at:new Date(Date.now()+60000).toISOString(),active_operation:""};
    if(held){held=false;return new Promise(resolve=>{release=()=>resolve(Response.json(state));});}
    return Response.json(state);
  };
  const writer=session(keys,{scope:tradeScope(keys),publish:next=>{view=next;}});
  try{
    await writer.status();assert.equal(view?.operationID,undefined);
    held=true;const idle=writer.status();
    await writer.execute("7","01".repeat(32),"submit",request,await savedPhase(keys));
    assert.equal(view?.operationID,"01".repeat(32));
    // Local journal observation has no authority to change this projection.
    release();await idle;assert.equal(view?.operationID,"01".repeat(32));
    await writer.status();assert.equal(view?.operationID,undefined);
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("idle lookup started during submission cannot clear its later successful fence",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply;
  let view:import("./types").WalletState["writer"],finishSubmit!:()=>void,finishStatus!:()=>void,holdStatus=false;
  serviceReply=async(_url,options)=>{
    const data=JSON.parse(options!.body as string),command=data.command??data.authorization.command;
    if(data.payload)return new Promise(resolve=>{finishSubmit=()=>resolve(Response.json({arkTxid:command.operation_id}));});
    const state={device:command.device,fence:"7",expires_at:new Date(Date.now()+60000).toISOString(),active_operation:""};
    if(holdStatus){holdStatus=false;return new Promise(resolve=>{finishStatus=()=>resolve(Response.json(state));});}
    return Response.json(state);
  };
  const writer=session(keys,{scope:tradeScope(keys),publish:next=>{view=next;}});
  try{
    await writer.status();const dispatch=writer.execute("7","01".repeat(32),"submit",request,await savedPhase(keys));
    holdStatus=true;const stale=writer.status();await entered(()=>typeof finishSubmit==="function"&&typeof finishStatus==="function");finishSubmit();await dispatch;
    assert.equal(view?.operationID,"01".repeat(32));
    finishStatus();await stale;assert.equal(view?.operationID,"01".repeat(32),"status preceded actual dispatch at the coordinator");
    await writer.status();assert.equal(view?.operationID,undefined);
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("late SDK receipt cannot resurrect cancelled authority or replace a subsequent operation",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply;
  let view:import("./types").WalletState["writer"],finishSubmit!:()=>void,first=true;
  serviceReply=async(_url,options)=>{
    const data=JSON.parse(options!.body as string),command=data.command??data.authorization.command;
    if(data.payload){
      if(first){first=false;return new Promise(resolve=>{finishSubmit=()=>resolve(Response.json({arkTxid:command.operation_id}));});}
      return Response.json({arkTxid:command.operation_id});
    }
    return Response.json({device:command.device,fence:"7",expires_at:new Date(Date.now()+60000).toISOString(),active_operation:""});
  };
  const writer=session(keys,{scope:tradeScope(keys),publish:next=>{view=next;}});
  try{
    await writer.status();const dispatch=writer.execute("7","01".repeat(32),"submit",request,await savedPhase(keys));
    await writer.command("cancel","7","01".repeat(32),"submit","00".repeat(32));
    assert.equal(view?.operationID,undefined);
    await writer.execute("7","02".repeat(32),"submit",request,await savedPhase(keys,"02".repeat(32)));
    assert.equal(view?.operationID,"02".repeat(32));
    finishSubmit();await dispatch;assert.equal(view?.operationID,"02".repeat(32));
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("missing provider receipts remain explicit pending progress for every guarded operation",async()=>{
  const keys=deriveKeys(newPhrase()),original=serviceReply;
  serviceReply=async()=>Response.json({code:"financial_uncertain",message:"private upstream details"},{status:409});
  try{
    const writer=session(keys,{scope:tradeScope(keys)});
    await assert.rejects(writer.execute("7","01".repeat(32),"submit",request,await savedPhase(keys)),error=>
      error instanceof ProviderConfirmationRequired&&(error as Error&{code:string}).code==="financial_uncertain"&&
      /funds for this payment are reserved/.test(error.message)&&!/private upstream/.test(error.message));
  }finally{serviceReply=original;keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("an interrupted transport checks the payment, while proven unsent work stays retryable",async()=>{
  const keys=deriveKeys(newPhrase()),writer=session(keys,{scope:tradeScope(keys)}),original=serviceReply;
  try{
    let sends=0;
    serviceReply=async()=>{sends++;throw new Error("private transport failure");};
    await assert.rejects(writer.execute("7","01".repeat(32),"submit",request,await savedPhase(keys)),ProviderConfirmationRequired);
    assert.equal(sends,2);
    serviceReply=async()=>Response.json({code:"financial_not_started",message:"private preflight failure"},{status:503});
    await assert.rejects(writer.execute("7","01".repeat(32),"submit",request,await savedPhase(keys)),error=>
      error instanceof FinancialPending && !(error instanceof ProviderConfirmationRequired) && /hasn’t been sent/.test(error.message));
  }finally{writer.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("offline exit can distinguish an unanswered writer status from a coordinator refusal",async()=>{
  const keys=deriveKeys(newPhrase()),client=session(keys),original=serviceReply;
  try{
    let calls=0;
    serviceReply=async()=>{calls++;throw new Error("private network detail");};
    await assert.rejects(client.status(),error=>
      error instanceof WalletRefusal&&!("code" in error)&&!error.message.includes("private"));
    assert.equal(calls,2);
    serviceReply=async()=>Response.json({code:"writer_busy",message:"another device"},{status:409});
    await assert.rejects(client.status(),{code:"writer_busy"});
  }finally{client.close();serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("unreadable dispatch replies remain uncertain without another transmission or invented receipt",async()=>{
  const keys=deriveKeys(newPhrase()),client=session(keys,{scope:tradeScope(keys)}),original=serviceReply;
  try{
    for(const status of [200,401,503])for(const body of ["<html>private upstream detail</html>","", "{","null","[]"]){
      let calls=0;
      serviceReply=async()=>{calls++;return new Response(body,{status});};
      await assert.rejects(client.execute("7","01".repeat(32),"submit",request,await savedPhase(keys)),error=>{
        assert.ok(error instanceof FinancialPending);
        assert.equal((error as FinancialPending & {code:string}).code,"writer_unavailable");
        assert.ok(error instanceof ProviderConfirmationRequired);
        assert.ok(!error.message.includes("private"));return true;
      });
      assert.equal(calls,1,"parsing failure never repeats the financial effect");
      await assert.rejects(client.status(),error=>error instanceof WalletRefusal&&!("code" in error)&&/trade service is unavailable/.test(error.message));
    }
  }finally{serviceReply=original;keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
});

test("exact service bytes commit before dispatch and survive concurrent metadata writes",async()=>{
 const {IDBObjectStore}=await import("fake-indexeddb");
 const {recoveryBundle,recoveryDigest}=await import("./recovery");
 const keys=deriveKeys(newPhrase()),client=session(keys,{scope:tradeScope(keys)}),id="15".repeat(32),entity=`financial:${id}:submit`;
 const payload={stage:"submit",request},bundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload});
 const saved={entity,...bundle,digest:recoveryDigest(payload),pending:1 as const,dispatch:{state:"prepared" as const},tradeObserved:["02".repeat(32)]};
 await saveRecovery(keys.accountID,saved);
 const put=IDBObjectStore.prototype.put,original=serviceReply;let calls=0;
 serviceReply=async()=>{calls++;return Response.json({arkTxid:id,finalArkTx:"fixture",signedCheckpointTxs:[]});};
 try{
  IDBObjectStore.prototype.put=function(value,...args){if((value as {service?:unknown}).service){this.transaction.abort();return undefined as unknown as IDBRequest;}return Reflect.apply(put,this,[value,...args]);};
  await assert.rejects(client.execute("1",id,"submit",request,bundle),/No request was sent/);assert.equal(calls,0);
  IDBObjectStore.prototype.put=put;
  await client.execute("1",id,"submit",request,bundle);assert.equal(calls,1);
  const retained=await recoveryRecord(keys.accountID,entity);assert.ok(retained?.service);
  await saveRecovery(keys.accountID,{...saved,pending:0});
  const concurrent=await recoveryRecord(keys.accountID,entity);
  assert.deepEqual(concurrent?.service,retained.service);assert.deepEqual(concurrent?.dispatch,saved.dispatch);assert.deepEqual(concurrent?.tradeObserved,saved.tradeObserved);
 }finally{IDBObjectStore.prototype.put=put;serviceReply=original;client.close();keys.coordination.fill(0);keys.recovery.fill(0);keys.lifecycles.fill(0);}
});

test("account claim uses one status read and stops on a competing fence",async()=>{
 const keys=deriveKeys(newPhrase()),writer=session(keys),calls:string[]=[],original=serviceReply;
 serviceReply=async(_op,options)=>{const {command}=JSON.parse(String(options?.body));calls.push(command.action);if(command.action==="claim"){assert.equal(command.expected_fence,"7");return Response.json({code:"writer_stale",message:"Another device claimed the fence."},{status:409});}return Response.json({fence:"7",active_operation:"",device:"",expires_at:new Date(0).toISOString()});};
 try{await assert.rejects(writer.claim(),/Another device/);assert.deepEqual(calls,["status","claim"]);}
 finally{serviceReply=original;writer.close();}
});

for(const outcome of ["renewed","writer_stale","writer_uncertain","journal replaced"]){
test(`a short owned idle lease renews by exact fence and stops on conflict: ${outcome}`,async()=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),original=serviceReply;
  let journal=savedTrade(scope);
  const writer=session(keys,{scope,journal:()=>journal});
  const actions:string[]=[];
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    actions.push(command.action);
    if(command.action==="claim"){
      assert.equal(command.expected_fence,"7");
      if(outcome.startsWith("writer_"))return Response.json({code:outcome,message:"Lease changed."},{status:409});
      if(outcome==="journal replaced")journal=savedTrade(scope);
    }
    return Response.json({device:command.device,fence:"7",active_operation:"",
      expires_at:new Date(Date.now()+(command.action==="claim"?120_000:40_000)).toISOString()});
  };
  try{
    await writer.status();
    if(outcome.startsWith("writer_")){
      await assert.rejects(writer.acquire("payment"),{code:outcome});
      assert.equal(writer.dispatchFence(),undefined);
    }else{
      assert.equal(await writer.acquire("payment"),outcome==="renewed");
      if(outcome==="renewed")assert.equal(await writer.acquire("payment"),true);
    }
    assert.deepEqual(actions,["status","claim"]);
  }finally{serviceReply=original;writer.close();}
});
}

test("fresh Take claims its signed trade scope during admission without a separate writer request",async()=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),journal=savedTrade(scope);
  const writer=new WriterSession(keys,{scope,journal:()=>journal,access:async()=>assert.fail("unexpected writer request")});
  try{
    const ready=await writer.prepareTake("take",true,async claim=>{
      assert.ok(claim);
      const {command}=claim,bytes=writerBytes(command);
      assert.equal(command.action,"claim");
      assert.equal(command.expected_fence,"0");
      assert.equal(command.key,keys.coordinationPublicKey);
      assert.deepEqual(command.scope,{trade_id:scope.trade_id,generation:scope.generation,actor:scope.actor});
      assert.ok(ed25519.verify(unhex(claim.coordination_signature),bytes,unhex(command.key)));
      assert.ok(ed25519.verify(unhex(claim.device_signature),bytes,unhex(command.device)));
      assert.ok(ed25519.verify(unhex(claim.actor_signature!),bytes,unhex(scope.actor)));
      assert.equal(writer.dispatchFence(),undefined);
      return {signature:"verified",writer:{device:command.device,fence:"1",active_operation:"",expires_at:new Date(Date.now()+120_000).toISOString()}};
    });
    assert.equal(ready,true);
    assert.equal(writer.dispatchFence("take"),"1");
  }finally{writer.close();}
});

for(const outcome of ["restored","stale","newer fence","journal replaced","wrong device","no lease","busy","bad receipt"]){
test(`Take admission preserves existing writer authority: ${outcome}`,async()=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),original=serviceReply,calls:string[]=[];
  let journal=savedTrade(scope);
  const writer=session(keys,{scope,journal:()=>journal}),expires_at=new Date(Date.now()+120_000).toISOString();
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    calls.push(command.action);
    return Response.json({device:"other",fence:"2",active_operation:"",expires_at});
  };
  try{
    const ready=writer.prepareTake("take",outcome!=="restored",async claim=>{
      calls.push("prepare");
      const signature="verified";
      if(outcome==="restored"){assert.equal(claim,undefined);return {signature};}
      assert.ok(claim);
      if(outcome==="stale"||outcome==="busy")return {signature,writerError:{code:"writer_"+outcome,message:"Lease changed."}};
      if(outcome==="no lease")return {signature};
      if(outcome==="bad receipt")throw new Error("Invalid receipt");
      if(outcome==="newer fence")await writer.status();
      if(outcome==="journal replaced")journal=savedTrade(scope);
      return {signature,writer:{device:outcome==="wrong device"?"other":claim.command.device,fence:"1",active_operation:"",expires_at}};
    });
    if(outcome==="busy")await assert.rejects(ready,{code:"writer_busy"});
    else if(outcome==="bad receipt")await assert.rejects(ready,/Invalid receipt/);
    else assert.equal(await ready,false);
    assert.equal(writer.dispatchFence("take"),undefined);
    assert.deepEqual(calls,["stale","restored","newer fence"].includes(outcome)?["prepare","status"]:["prepare"]);
  }finally{serviceReply=original;writer.close();}
});
}

for(const fence of ["0","7","8"])test(`seller release lookup overlaps consent, then only claims the exact idle fence ${fence}`,async()=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),original=serviceReply,actions:string[]=[];
  const journal=savedTrade(scope),writer=session(keys,{scope,journal:()=>journal});
  let answer!:()=>void;
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    actions.push(command.action+":"+command.expected_fence);
    if(command.action==="status")return new Promise(resolve=>{answer=()=>resolve(Response.json({
      device:fence==="0"?"":fence==="8"?writer.publicKey:"old",fence,active_operation:"",
      expires_at:fence==="0"?"":new Date(fence==="8"?Date.now()+20000:0).toISOString()}));});
    return Response.json({device:command.device,fence:"8",active_operation:"",expires_at:new Date(Date.now()+120_000).toISOString()});
  };
  try{
    const approved=writer.prepareRelease("payout");
    assert.ok(approved);
    await entered(()=>!!answer);
    assert.deepEqual(actions,["status:0"]);
    answer();
    await new Promise<void>(resolve=>setImmediate(resolve));
    approved(true);
    assert.equal(writer.dispatchFence(),undefined);
    assert.equal(await writer.acquire("payout"),true);
    assert.equal(writer.dispatchFence("payout"),"8");
    assert.equal(writer.prepareRelease("payout"),undefined,"a known device needs no speculative request");
    assert.deepEqual(actions,["status:0","claim:"+fence]);
  }finally{writer.close();serviceReply=original;}
});

for(const change of ["refusal","other payout","journal replaced","active","live","lost status","newer status"]){
test(`seller release lookup cannot confer device authority after ${change}`,async()=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),original=serviceReply,actions:string[]=[];
  let journal=savedTrade(scope);
  const writer=session(keys,{scope,journal:()=>journal}),future=new Date(Date.now()+120_000).toISOString();
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    actions.push(command.action);
    if(actions.length===1){
      if(change==="lost status")return Response.json({message:"Unavailable",code:"unavailable"},{status:503});
      return Response.json({device:change==="live"?"other":command.device,fence:"7",active_operation:change==="active"?"payout":"",
        expires_at:change==="live"?future:new Date(0).toISOString()});
    }
    return Response.json({device:"other",fence:"8",active_operation:"",expires_at:future});
  };
  try{
    const handoff=writer.prepareRelease("payout");
    assert.ok(handoff);
    await entered(()=>actions.length>0);
    if(change==="newer status")await writer.status();
    handoff(change!=="refusal");
    if(change==="journal replaced")journal=savedTrade(scope);
    assert.equal(writer.dispatchFence("payout"),undefined);
    assert.equal(await writer.acquire(change==="other payout"?"other":"payout"),false);
    assert.deepEqual(actions,change==="newer status"?["status","status","status"]:["status","status"]);
  }finally{writer.close();serviceReply=original;}
});
}

for(const reason of ["stalled","transport failure","stale"] as const)
test("seller release lookup adds no wait or retry on "+reason,async t=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),original=serviceReply,actions:string[]=[];
  const journal=savedTrade(scope),writer=session(keys,{scope,journal:()=>journal});
  let now=Date.now(),finish:(()=>void)|undefined;
  t.mock.method(Date,"now",()=>now);
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    actions.push(command.action+":"+command.expected_fence);
    if(actions.length===1){
      if(reason==="stalled")await new Promise<void>(resolve=>{finish=resolve;});
      if(reason==="transport failure")throw Error("disconnected");
      return Response.json({device:"",fence:"0",active_operation:"",expires_at:""});
    }
    return Response.json({device:"another device",fence:"8",active_operation:"",expires_at:new Date(now+120_000).toISOString()});
  };
  try{
    const deliver=writer.prepareRelease("payout")!;
    await entered(()=>actions.length>0);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual(actions,["status:0"]);
    if(reason==="stale")now+=2000;
    deliver(true);
    const acquired=writer.acquire("payout");
    await entered(()=>actions.length>1);
    assert.deepEqual(actions,["status:0","status:0"]);
    assert.equal(await acquired,false);
    assert.equal(writer.dispatchFence("payout"),undefined);
  }finally{finish?.();writer.close();serviceReply=original;}
});

test("seller release lookup never retries a stale claim on another fence",async()=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),original=serviceReply,actions:string[]=[];
  const journal=savedTrade(scope),writer=session(keys,{scope,journal:()=>journal});
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    actions.push(command.action+":"+command.expected_fence);
    if(command.action==="status")return Response.json({device:"old",fence:"7",active_operation:"",expires_at:new Date(0).toISOString()});
    return Response.json({code:"writer_stale",message:"Fence changed."},{status:409});
  };
  try{
    const handoff=writer.prepareRelease("payout");
    assert.ok(handoff);
    await entered(()=>actions.length===1);
    handoff(true);
    await assert.rejects(writer.acquire("payout"),{code:"writer_stale"});
    assert.equal(writer.dispatchFence(),undefined);
    assert.deepEqual(actions,["status:0","claim:7"]);
  }finally{writer.close();serviceReply=original;}
});

test("a seller can reclaim its released take lease only at the exact idle fence",async()=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),original=serviceReply;
  const journal=savedTrade(scope),writer=session(keys,{scope,journal:()=>journal}),calls:string[]=[];
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    calls.push(command.action+":"+command.expected_fence);
    const released=command.action==="release";
    return Response.json({device:command.device,fence:released?"7":"8",active_operation:"",
      expires_at:new Date(released?0:Date.now()+120_000).toISOString()});
  };
  try{
    await writer.command("release","7");
    assert.equal(writer.dispatchFence(),undefined);
    assert.equal(await writer.acquire("payout"),true);
    assert.equal(writer.dispatchFence(),"8");
    assert.deepEqual(calls,["release:7","claim:7"]);
  }finally{serviceReply=original;writer.close();}
});

test("an expired writer can only resume the exact saved operation in its own generation",async()=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),original=serviceReply;
  let journal=savedTrade({...scope,generation:crypto.randomUUID()},false);
  const writer=session(keys,{scope,journal:()=>journal});
  const actions:string[]=[];
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    actions.push(command.action);
    const state={device:"other",fence:"7",expires_at:new Date(0).toISOString(),active_operation:"saved"};
    if(command.action==="status")return Response.json(state);
    assert.equal(command.action,"resume");
    assert.equal(command.expected_fence,"7");
    assert.equal(command.operation_id,"saved");
    assert.equal(command.phase,"submit");
    assert.equal(command.digest,hex(sha256(new TextEncoder().encode(JSON.stringify(request)))));
    return Response.json({...state,device:command.device,fence:"8",expires_at:new Date(Date.now()+120_000).toISOString()});
  };
  try{
    assert.equal(await writer.acquire("other","take"),false);
    assert.equal(await writer.acquire("saved","take"),false);
    journal=savedTrade(scope,false);
    assert.equal(await writer.acquire("saved","take"),true);
    assert.equal(writer.dispatchFence("saved"),"8");
    assert.equal(writer.dispatchFence("other"),undefined);
    assert.deepEqual(actions,["status","status","status","resume"]);
  }finally{serviceReply=original;writer.close();}
});

for(const change of ["unchanged","renewed","reclaimed"]){
test(`a take releases only its original idle lease after reconciliation: ${change}`,async()=>{
  const keys=deriveKeys(newPhrase()),scope=tradeScope(keys),original=serviceReply;
  const journal=savedTrade(scope),writer=session(keys,{scope,journal:()=>journal});
  const actions:string[]=[],expiry=Date.now()+120_000;
  serviceReply=async(_url,options)=>{
    const {command}=JSON.parse(options!.body as string);
    actions.push(command.action);
    return Response.json({device:command.device,fence:actions.length===3&&change==="reclaimed"?"8":"7",
      expires_at:new Date(expiry+(actions.length===3&&change==="renewed"?60_000:0)).toISOString(),
      active_operation:actions.length===1?"saved":""});
  };
  try{
    writer.reconcile();
    const release=await writer.observedTake("saved",request);
    assert.ok(release);
    assert.equal(writer.dispatchFence(),"7");
    await writer.status();
    await release();
    assert.equal(writer.dispatchFence(),change==="reclaimed"?"8":"7");
    assert.deepEqual(actions,["status","reconcile","status",...change==="unchanged"?["release"]:[]]);
  }finally{serviceReply=original;writer.close();}
});
}
