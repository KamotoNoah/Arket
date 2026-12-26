import {test,after} from "node:test";
import assert from "node:assert/strict";
import type {Trade} from "../protocol";
import {chatScope,tradeChats} from "../trade/trade-chat";
import {RecoveryFailure,type WalletCommand,type WalletReply,type WalletState} from "./types";

// Exercise the actual client RPC path; no second client or test-only runtime API.
class WorkerFixture {
  static instances:WorkerFixture[]=[];
  messages:{id:string;command:WalletCommand}[]=[];
  onmessage?: (event:{data:unknown})=>void;
  onerror?: (event:ErrorEvent)=>void;
  onmessageerror?: (event:MessageEvent)=>void;
  terminated=false;
  constructor(){WorkerFixture.instances.push(this);}
  postMessage(message:{id:string;command:WalletCommand}){this.messages.push(message);}
  terminate(){this.terminated=true;}
  reply(result:WalletReply){this.onmessage?.({data:{id:this.messages.findLast(message=>message.id)!.id,result}});}
}
const Native=globalThis.Worker;
const nativeListen=globalThis.addEventListener,networkEvents=new EventTarget();
const nativeDocument=globalThis.document,documentEvents=Object.assign(new EventTarget(),{visibilityState:"visible"});
globalThis.document=documentEvents as unknown as Document;
globalThis.addEventListener=networkEvents.addEventListener.bind(networkEvents);
globalThis.Worker=WorkerFixture as unknown as typeof Worker;
const {wallet,reconciling,observeWalletWorker,withLockedWalletForRestart}=await import("./client");
after(()=>{wallet.lock();globalThis.Worker=Native;globalThis.addEventListener=nativeListen;globalThis.document=nativeDocument;});
// Locking keeps the worker and its relay transport; each case starts from a
// quiet fixture exactly as a fresh page would observe its first commands.
const lockWallet=()=>{wallet.lock();for(const instance of WorkerFixture.instances)instance.messages.length=0;};

test("warming a locked browser starts one worker without sending a command",async()=>{
 lockWallet();
 const count=WorkerFixture.instances.length;
 wallet.warmUnlock();wallet.warmUnlock();
 const worker=WorkerFixture.instances.at(-1)!;
 assert.equal(WorkerFixture.instances.length,count+1);
 assert.deepEqual(worker.messages,[]);
 const pending=wallet.inspect();
 assert.equal(WorkerFixture.instances.at(-1),worker);
 worker.reply({});await pending;lockWallet();
});

test("resume coalesces an offline/visible/focus burst without delaying continuity invalidation",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});lockWallet();
 const active=wallet.inspect(),worker=WorkerFixture.instances.at(-1)!;
 worker.reply({state:{status:"unlocked",connected:true,sessionActor:"current",preparation:{phase:"ready"}}});await active;
 const count=()=>worker.messages.filter(message=>message.command.method==="resume").length;
 networkEvents.dispatchEvent(new Event("offline"));assert.equal(worker.messages.at(-1)!.command.method,"networkChanged");
 documentEvents.visibilityState="hidden";documentEvents.dispatchEvent(new Event("visibilitychange"));
 networkEvents.dispatchEvent(new Event("online"));assert.equal(count(),0);
 documentEvents.visibilityState="visible";documentEvents.dispatchEvent(new Event("visibilitychange"));
 for(let i=0;i<10;i++){networkEvents.dispatchEvent(new Event("focus"));networkEvents.dispatchEvent(new Event("online"));}
 t.mock.timers.tick(100);assert.equal(count(),1);
 for(let i=0;i<10;i++)networkEvents.dispatchEvent(new Event("focus"));t.mock.timers.tick(1000);assert.equal(count(),1);
 assert.equal(worker.messages.filter(message=>!["inspect","resume","networkChanged"].includes(message.command.method)).length,0);
 lockWallet();
});

test("lock and account replacement cancel deferred resume without starting another worker",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});lockWallet();const before=WorkerFixture.instances.length;
 networkEvents.dispatchEvent(new Event("offline"));networkEvents.dispatchEvent(new Event("online"));t.mock.timers.tick(1000);
 assert.equal(WorkerFixture.instances.length,before);
 const first=wallet.inspect(),old=WorkerFixture.instances.at(-1)!;old.reply({state:{status:"unlocked",connected:true,sessionActor:"old"}});await first;
 networkEvents.dispatchEvent(new Event("offline"));networkEvents.dispatchEvent(new Event("online"));lockWallet();
 const next=wallet.inspect(),worker=WorkerFixture.instances.at(-1)!;worker.reply({state:{status:"unlocked",connected:true,sessionActor:"new"}});await next;
 t.mock.timers.tick(1000);assert.equal(worker.messages.length,1);assert.equal(old.messages.some(message=>message.command.method==="resume"),false);lockWallet();
});

test('diagnostic observer follows existing worker lifetime without creating a wallet',async()=>{
  WorkerFixture.instances.at(-1)?.onerror?.({preventDefault(){}} as ErrorEvent);lockWallet();
  const before=WorkerFixture.instances.length,seen:unknown[]=[];
  const stop=observeWalletWorker(worker=>seen.push(worker));
  assert.equal(WorkerFixture.instances.length,before);assert.deepEqual(seen,[]);
  const first=wallet.inspect(),old=WorkerFixture.instances.at(-1)!;old.reply({});await first;
  assert.equal(seen[0],old);
  // Locking discards keys in the worker and keeps its transport attached.
  lockWallet();assert.equal(seen.length,1);
  const second=wallet.inspect();assert.equal(WorkerFixture.instances.at(-1),old);old.reply({});await second;assert.equal(seen.length,1);
  // A failed worker is terminated and detached; only its replacement attaches.
  old.onerror?.({preventDefault(){}} as ErrorEvent);assert.equal(old.terminated,true);assert.equal(seen[1],undefined);
  const third=wallet.inspect(),next=WorkerFixture.instances.at(-1)!;next.reply({});await third;
  assert.notEqual(next,old);assert.equal(seen[2],next);stop();lockWallet();assert.equal(seen.length,3);
});

test("network changes notify only the current worker without waiting for pending commands",async()=>{
  try{
    lockWallet();const before=WorkerFixture.instances.length;
    networkEvents.dispatchEvent(new Event("offline"));
    assert.equal(WorkerFixture.instances.length,before);
    const pending=wallet.inspect(),current=WorkerFixture.instances.at(-1)!,created=WorkerFixture.instances.length;
    const rejected=assert.rejects(pending,/Wallet locked/);
    networkEvents.dispatchEvent(new Event("offline"));
    assert.equal(current.messages.at(-1)!.command.method,"networkChanged");
    lockWallet();await rejected;
    // The retained worker serves the next session; earlier notices are not replayed.
    const opened=wallet.inspect();assert.equal(WorkerFixture.instances.at(-1),current);
    current.reply({state:{status:"unlocked",connected:true}});await opened;
    assert.deepEqual(current.messages.map(({command})=>command.method),["inspect"]);
    networkEvents.dispatchEvent(new Event("online"));
    assert.deepEqual(current.messages.map(({command})=>command.method),["inspect","networkChanged"]);
    assert.equal(WorkerFixture.instances.length,created);
  }finally{lockWallet();}
});

test("locking releases old coalesced reads without deleting a new worker's in-flight read",async()=>{
  try{
    const old=wallet.inspect(),rejected=assert.rejects(old,/Wallet locked/);lockWallet();
    const active=wallet.inspect(),worker=WorkerFixture.instances.at(-1)!;
    await rejected;
    assert.equal(wallet.inspect(),active);assert.equal(worker.messages.length,1);
    worker.reply({state:{status:"locked",connected:false}});await active;
  }finally{lockWallet();}
});
test("a delayed saved-session reply preserves the replacement ticket and capsule",async t=>{
  const {IDBFactory}=await import("fake-indexeddb");
  const {readHandoff,writeHandoff}=await import("./reload-session");
  const {saveSessionCapsule,takeSessionCapsule}=await import("./vault");
  const values=new Map<string,string>();
  const originals=["indexedDB","localStorage"].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)] as const);
  Object.defineProperty(globalThis,"indexedDB",{configurable:true,value:new IDBFactory()});
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value),removeItem:(key:string)=>values.delete(key)}});
  try{
    lockWallet();
    const stale="ab".repeat(32),replacement="cd".repeat(32);
    const capsule={iv:new Uint8Array(12),ciphertext:new ArrayBuffer(16)};
    await saveSessionCapsule(stale,capsule);
    writeHandoff(stale,Date.now());
    networkEvents.dispatchEvent(new Event("focus"));
    const worker=WorkerFixture.instances.at(-1)!;
    await t.waitFor(()=>assert.equal(worker.messages.at(-1)?.command.method,"inspect"));
    await saveSessionCapsule(replacement,capsule);
    writeHandoff(replacement,Date.now());

    worker.reply({state:{status:"unlocked",connected:false,sessionActor:"stale"}});
    assert.equal(worker.messages.at(-1)?.command.method,"lock");
    assert.equal(readHandoff(30)?.ticket,replacement);
    assert.deepEqual(await takeSessionCapsule(replacement),capsule);

    networkEvents.dispatchEvent(new Event("focus"));
    await t.waitFor(()=>assert.deepEqual(worker.messages.at(-1)?.command,{method:"inspect",handoff:{ticket:replacement,capsule}}));
    worker.reply({state:{status:"unlocked",connected:false,sessionActor:"replacement"}});
    assert.equal(worker.messages.at(-1)?.command.method,"inspect");
  }finally{
    lockWallet();
    for(const [key,descriptor] of originals){
      if(descriptor)Object.defineProperty(globalThis,key,descriptor);
      else Reflect.deleteProperty(globalThis,key);
    }
  }
});

test("connection restart guards work, clears saved sign-in and preserves setup on failure",async()=>{
  const {IDBFactory}=await import("fake-indexeddb");
  const {readHandoff,writeHandoff}=await import("./reload-session");
  const {saveSessionCapsule,takeSessionCapsule}=await import("./vault");
  const db=Object.getOwnPropertyDescriptor(globalThis,"indexedDB"),storage=Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  const values=new Map<string,string>();
  let ticketReads=0;
  Object.defineProperty(globalThis,"indexedDB",{configurable:true,value:new IDBFactory()});
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{getItem:(key:string)=>{if(key==="arket.v3.mutinynet:arket-local-v1.reload")ticketReads++;return values.get(key)??null;},setItem:(key:string,value:string)=>values.set(key,value),removeItem:(key:string)=>values.delete(key)}});
  try{
    const opening=wallet.inspect(),worker=WorkerFixture.instances.at(-1)!;
    worker.reply({state:{status:"unlocked",connected:true,sessionActor:"restart"}});await opening;
    const ticket="ab".repeat(32);
    await saveSessionCapsule(ticket,{iv:new Uint8Array(12),ciphertext:new ArrayBuffer(16)});
    writeHandoff(ticket,Date.now());
    let restarted=false;
    const restart=async()=>{
      assert.equal(readHandoff(30),undefined);
      assert.equal(await takeSessionCapsule(ticket),undefined);
      restarted=true;
    };
    const payment=wallet.send("fixture","500");
    await assert.rejects(withLockedWalletForRestart(restart),/Finish the current/);
    worker.reply({});await payment;
    const refused=withLockedWalletForRestart(restart);
    const msg=worker.messages.at(-1)!;assert.equal(msg.command.method,"lockForRestart");
    worker.onmessage?.({data:{id:msg.id,error:"Wallet busy"}});
    await assert.rejects(refused,/Wallet busy/);
    assert.equal(restarted,false);assert.equal(readHandoff(30)?.ticket,ticket);assert.ok(await takeSessionCapsule(ticket));
    const allowed=withLockedWalletForRestart(restart);
    await assert.rejects(wallet.send("fixture","500"),/restarting/);
    worker.reply({state:{status:"locked",connected:false}});await allowed;
    assert.equal(restarted,true);

    const empty=wallet.inspect();
    worker.reply({state:{status:"empty",connected:false}});await empty;
    const failed=withLockedWalletForRestart(async()=>{throw new Error("Tor unavailable");});
    worker.reply({state:{status:"empty",connected:false}});
    await assert.rejects(failed,/Tor unavailable/);
    const reads=ticketReads;
    networkEvents.dispatchEvent(new Event("focus"));
    assert.equal(ticketReads,reads,"setup does not try to resume a locked wallet on focus");
  }finally{
    lockWallet();
    for(const [key,descriptor] of [["indexedDB",db],["localStorage",storage]] as const){
      if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);
    }
  }
});

test("saved trade display can arrive before pending commands; lock discards late display",async()=>{
  try{
    const opening=wallet.inspect(),worker=WorkerFixture.instances.at(-1)!;
    worker.reply({state:{status:"unlocked",connected:false,sessionActor:"display"}});await opening;
    const seen:WalletReply[]=[];
    let finished=false;
    const pending=wallet.tradeIDs(view=>seen.push(view)).finally(()=>{finished=true;});
    const rejected=assert.rejects(pending,/Wallet locked/);
    const id=worker.messages.at(-1)!.id;
    const display={cachedTrades:[],cachedActors:{}};
    worker.onmessage?.({data:{id,display}});
    await Promise.resolve();
    assert.deepEqual(seen,[display]);assert.equal(finished,false);
    wallet.lock();await rejected;
    worker.onmessage?.({data:{id,display}});
    assert.deepEqual(seen,[display]);
  }finally{lockWallet();}
});
test("trade chat receives an early worker refusal and ignores delivery after locking",async()=>{
  const trade={id:"one",maker:"alice",taker:"bob",state:"funded"} as Trade;
  const scope=chatScope(trade,{generation:"first",locks:[]},"alice","chat");
  const room=tradeChats().open(scope,true);
  const close=room.subscribe(()=>{});
  try{
    const opening=wallet.inspect(),worker=WorkerFixture.instances.at(-1)!;
    worker.reply({state:{status:"unlocked",connected:true,sessionActor:"chat"}});await opening;
    room.observe({wallet,trade,admission:scope.admission,revision:0,connected:true,connecting:false,onMessage:()=>{}});
    worker.reply({messages:[]});await tick();
    room.edit("Keep me");
    const first=room.send();
    assert.equal(worker.messages.at(-1)!.command.method,"tradeChat");
    const refuse=(id:string,trade="one")=>worker.onmessage?.({data:{chat:{id,trade,status:"refused",message:"Chat closed"}}});
    refuse("first");refuse("another");
    worker.reply({chatSaved:{id:"first"}});await first;
    assert.equal(room.snapshot().draft.error,"Chat closed");
    assert.equal(room.snapshot().draft.text,"Keep me");
    const retry=room.send();
    worker.reply({chatSaved:{id:"retry"}});await retry;
    refuse("retry","another room");
    assert.equal(room.snapshot().messages[0].pending,true);
    wallet.lock();
    refuse("retry");
    assert.equal(room.snapshot().draft.error,undefined);
    assert.equal(room.snapshot().messages[0].pending,true);
  }finally{close();lockWallet();}
});

test("a failed worker is terminated and its late errors cannot touch the replacement",async()=>{
  try{
    const old=wallet.inspect(),worker=WorkerFixture.instances.at(-1)!,rejected=assert.rejects(old,/wallet worker stopped/);
    worker.onerror?.({preventDefault(){}} as ErrorEvent);await rejected;
    assert.equal(worker.terminated,true);
    const active=wallet.inspect(),replacement=WorkerFixture.instances.at(-1)!;
    worker.onerror?.({preventDefault(){}} as ErrorEvent);
    assert.equal(wallet.inspect(),active);assert.equal(replacement.terminated,false);
    replacement.reply({state:{status:"locked",connected:false}});await active;
  }finally{lockWallet();}
});
test("reconciliation crosses the worker boundary explicitly, never through error text",async()=>{
  try{
    const opened=wallet.inspect();
    WorkerFixture.instances.at(-1)!.reply({state:{status:"unlocked",connected:true}});
    await opened;
    for(const pending of [undefined,"effect"] as const){
      const call=wallet.checkPayment("fixture"),worker=WorkerFixture.instances.at(-1)!;
      const rejected=assert.rejects(call,error=>{
        assert.equal(reconciling(error),pending==="effect");
        assert.equal((error as Error).message,"Finalization outcome is uncertain; saved for observation.");
        return true;
      });
      worker.onmessage?.({data:{id:worker.messages.at(-1)!.id,error:"Finalization outcome is uncertain; saved for observation.",pending}});
      await rejected;
    }
  }finally{lockWallet();}
});

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("ordinary import consent is sent only for the explicit restore choice",async()=>{
  try{
    for(const ordinaryOnly of [false,true]){
      lockWallet();
      const restore=wallet.restore("fixture concealed phrase","fixture password",ordinaryOnly);
      const active=WorkerFixture.instances.at(-1)!;
      const {reloadTicket,...command}=active.messages.at(-1)!.command as Extract<WalletCommand,{method:"restore"}>;
      assert.match(reloadTicket!,/^[0-9a-f]{64}$/);
      assert.deepEqual(command,{method:"restore",phrase:"fixture concealed phrase",password:"fixture password",...(ordinaryOnly?{ordinaryOnly:true}:{})});
      active.reply({state:{status:"unlocked",connected:false}});await restore;
    }
  }finally{lockWallet();}
});

test("restoring an Arket account coalesces reservation admission; failure never selects ordinary import",async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",marketRecoveryRequired:true};
  const active=await openingState(view);
  try{
    const opening=wallet.prepare();assert.equal(wallet.prepare(),opening);
    active.reply({state:view});await tick();
    assert.equal(active.messages.at(-1)!.command.method,"restoreReservations");
    active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"Saved archive unavailable"}});await opening;
    assert.equal(active.messages.filter(({command})=>command.method==="restoreReservations").length,1);
    assert.equal(active.messages.some(({command})=>command.method==="restore"),false);
  }finally{lockWallet();}
});

test("trade preparation does not repeat a failed account-archive read",async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",marketRecoveryRequired:true};
  const active=await openingState(view);
  try{
    const opening=wallet.prepareMarketplace(),failed=assert.rejects(opening,error=>error instanceof RecoveryFailure&&error.issue.kind==="unavailable");
    active.reply({state:view});await tick();
    active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"unavailable",recoveryIssue:{kind:"unavailable",service:"original.example"}}});
    await failed;
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","configure","restoreReservations"]);
  }finally{lockWallet();}
});


async function openingState(extra: Partial<WalletState> = {}) {
  lockWallet();
  const opening = wallet.inspect(), active = WorkerFixture.instances.at(-1)!;
  active.reply({ state: { status: "unlocked", connected: false, sessionActor: "session", ...extra } });
  await opening;
  return active;
}

for(const kind of ["unavailable","incomplete"] as const)
test(`Arket restore falls back once to authenticated configured backups after ${kind} coordinator history`,async()=>{
  const relays=["wss://original-a.example","wss://original-b.example","wss://original-c.example"];
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",marketRecoveryRequired:true,discoveryRequired:true,relays};
  const active=await openingState(view);
  try{
    const opening=wallet.prepare();active.reply({state:view});await tick();
    const archive=active.messages.find(({command})=>command.method==="restoreReservations")!;
    const discovery=active.messages.find(({command})=>command.method==="discover")!;
    active.onmessage?.({data:{id:archive.id,error:"archive unavailable",recoveryIssue:{kind}}});await tick();
    const backup=active.messages.at(-1)!;
    assert.deepEqual(backup.command,{method:"recovery",relays});
    const manual=wallet.recovery(relays);
    assert.equal(active.messages.filter(({command})=>command.method==="recovery").length,1,"Settings and startup join the same restore");
    active.onmessage?.({data:{id:backup.id,result:{state:{...view,recoveryVerified:true}}}});
    await manual;await tick();
    // Authentic backup records do not establish freshness; discovery still publishes.
    assert.equal(active.messages.some(({command})=>command.method==="restore"||command.method==="writer"),false);
    active.onmessage?.({data:{id:discovery.id,result:{state:{...view,recoveryVerified:true,discoveryRequired:false}}}});
    await opening;
    const retry=wallet.prepare();active.reply({state:{...view,recoveryVerified:true,discoveryRequired:false}});await tick();
    assert.equal(active.messages.at(-1)!.command.method,"restoreReservations");
    active.reply({state:{...view,recoveryVerified:true,discoveryRequired:false,marketRecoveryRequired:false}});
    await retry;await wallet.prepareMarketplace();
    assert.equal(active.messages.filter(({command})=>command.method==="restoreReservations").length,2);
    assert.equal(active.messages.filter(({command})=>command.method==="discover").length,1);
  }finally{lockWallet();}
});

for(const kind of ["invalid","unresolved","authority"] as const)
test(`Arket restore does not obscure ${kind} coordinator evidence by trying another archive`,async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",marketRecoveryRequired:true,relays:["wss://a","wss://b"]};
  const active=await openingState(view);
  try{
    const opening=wallet.prepareMarketplace(),failed=assert.rejects(opening,error=>(error as {issue?:{kind:string}}).issue?.kind===kind);
    active.reply({state:view});await tick();
    active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"archive failure",recoveryIssue:{kind}}});await failed;
    assert.equal(active.messages.some(({command})=>command.method==="recovery"),false);
  }finally{lockWallet();}
});

for(const kind of ["unavailable","incomplete","invalid"] as const)
test(`failed automatic backup restore retains the ${kind} blocker without looping or authorizing import`,async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",marketRecoveryRequired:true,relays:["wss://a","wss://b"]};
  const active=await openingState(view);
  try{
    const issue={kind,service:"original.example",...(kind==="unavailable"?{reason:"auth-failed"}:{})};
    const opening=wallet.prepareMarketplace(),failed=assert.rejects(opening,error=>{
      assert.ok(error instanceof RecoveryFailure);
      assert.deepEqual(error.issue,issue);
      assert.doesNotMatch(error.message,/private/);
      if(kind==="unavailable")assert.match(error.message,/verify your wallet/);
      return true;
    });
    active.reply({state:view});await tick();
    active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"missing",recoveryIssue:{kind:"incomplete"}}});await tick();
    active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"private backup failure",recoveryIssue:issue}});await failed;
    const count=active.messages.length;await tick();assert.equal(active.messages.length,count);
    assert.equal(active.messages.some(({command})=>command.method==="restore"||command.method==="writer"),false);
  }finally{lockWallet();}
});

test("locking during automatic backup restoration cannot admit a replacement session",async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",marketRecoveryRequired:true,relays:["wss://a","wss://b"]};
  const old=await openingState(view),opening=wallet.prepare();old.reply({state:view});await tick();
  old.onmessage?.({data:{id:old.messages.at(-1)!.id,error:"missing",recoveryIssue:{kind:"incomplete"}}});await tick();
  assert.equal(old.messages.at(-1)!.command.method,"recovery");
  lockWallet();const replacement=await openingState({...view,sessionActor:"replacement"});
  old.reply({state:{...view,marketRecoveryRequired:false}});await opening;await tick();
  assert.equal(replacement.messages.length,1);assert.equal(replacement.terminated,false);lockWallet();
});

test("ordinary opening coalesces and keeps saved services without auditing or claiming",async()=>{
  const active=await openingState({relays:["wss://saved-a.example","wss://saved-b.example"]});
  try{
    const opening=wallet.prepare();assert.equal(wallet.prepare(),opening);
    const view:WalletState={status:"unlocked",connected:false,sessionActor:"session"};
    active.reply({state:view});await tick();
    assert.equal(active.messages.at(-1)!.command.method,"connect");
    active.reply({state:{...view,connected:true}});await opening;
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","configure","connect"]);
  }finally{lockWallet();}
});

test("phrase opening discovers once despite unavailable backup protection",async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",discoveryRequired:true,recoveryIssue:{kind:"unavailable"}};
  const active=await openingState(view);
  try{
    const opening=wallet.prepare();active.reply({state:view});await tick();
    assert.equal(active.messages.at(-1)!.command.method,"discover");
    const discovered={...view,discoveryRequired:false};active.reply({state:discovered});await opening;
    const again=wallet.prepare();active.reply({state:discovered});await again;
    assert.equal(active.messages.filter(({command})=>command.method==="discover").length,1);
    assert.equal(active.messages.some(({command})=>["writer","recovery"].includes(command.method)),false);
  }finally{lockWallet();}
});

test("incomplete discovery preserves partial observation and waits for an explicit retry",async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",discoveryRequired:true};
  const active=await openingState(view);
  try{
    const opening=wallet.prepare();active.reply({state:view});await tick();
    active.onmessage?.({data:{id:active.messages.at(-1)!.id,state:view,error:"Financial wallet discovery is incomplete."}});
    await opening;const count=active.messages.length;await tick();assert.equal(active.messages.length,count);
    const retry=wallet.prepare();active.reply({state:view});await tick();
    active.reply({state:{...view,discoveryRequired:false}});await retry;
    assert.equal(active.messages.filter(({command})=>command.method==="discover").length,2);
    assert.equal(active.messages.some(({command})=>command.method==="writer"),false);
  }finally{lockWallet();}
});

test("locking during opening makes delayed replies inert",async()=>{
  const active=await openingState(),opening=wallet.prepare();
  lockWallet();const replacement=await openingState({sessionActor:"replacement"});
  active.reply({state:{status:"unlocked",connected:true,sessionActor:"session"}});
  await opening;await tick();assert.equal(replacement.messages.length,1);assert.equal(replacement.terminated,false);
  lockWallet();
});

test("failed configuration does not start SDK provider reads",async()=>{
  const active=await openingState();
  try{
    const opening=wallet.prepare();
    active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"Wallet configuration unavailable"}});
    await opening;
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","configure"]);
  }finally{lockWallet();}
});

test("a successful balance observation clears a paused connection without reopening",async()=>{
  const active=await openingState({availableSats:"42000"});
  try{
    const opening=wallet.prepare();
    active.reply({});
    await tick();
    active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"Provider unavailable"}});
    await opening;
    active.onmessage?.({data:{state:{status:"unlocked",sessionActor:"session",connected:true,availableSats:"43000"}}});
    await wallet.prepareMarketplace();
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","configure","connect"]);
  }finally{lockWallet();}
});

test("an explicit recovery audit neither reconnects nor starts phrase discovery",async()=>{
  const active=await openingState({connected:true,discoveryRequired:true});
  try{
    const audit=wallet.recovery(["wss://a","wss://b"]);
    active.reply({state:{status:"unlocked",connected:true,sessionActor:"session",recoveryVerified:true,discoveryRequired:true}});await audit;
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","recovery"]);
  }finally{lockWallet();}
});

test("persisted uncertainty does not prevent discovery or replace its SDK session",async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",discoveryRequired:true,
    financialRecovery:{unresolved:1,exitTargets:0,backupPending:0,observed:0}};
  const active=await openingState(view);
  try{
    const opening=wallet.prepare();active.reply({state:view});await tick();
    assert.equal(active.messages.at(-1)!.command.method,"discover");
    active.reply({state:{...view,discoveryRequired:false}});await opening;
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","configure","discover"]);
    assert.equal(active.terminated,false);
  }finally{lockWallet();}
});

test("marketplace preparation does not audit replicas or initialize account-wide spending authority",async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",relays:["wss://a","wss://b"]};
  const active=await openingState(view);
  try{
    const opening=wallet.prepareMarketplace();active.reply({state:view});await tick();
    await opening;
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","configure"]);
    await wallet.prepareMarketplace();
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","configure"],"ready approval does not repeat startup work");
  }finally{lockWallet();}
});

test("marketplace preparation preserves an uncertain fence without initialization",async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",recoveryVerified:true,
    financialRecovery:{unresolved:1,exitTargets:0,backupPending:0,observed:0}};
  const active=await openingState(view);
  try{
    const opening=wallet.prepareMarketplace();active.reply({state:view});await opening;
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","configure"]);
  }finally{lockWallet();}
});

test("destination parsing coalesces and rejects replies from a locked session",async()=>{
  const active=await openingState({connected:true});
  try{
    const first=wallet.destination("fixture address");assert.equal(wallet.destination("fixture address"),first);
    active.reply({destinations:[{rail:"ark",address:"fixture address"}]});
    assert.deepEqual((await first).destinations,[{rail:"ark",address:"fixture address"}]);
    const stale=wallet.destination("other address"),rejected=assert.rejects(stale,/Wallet locked/);
    wallet.lock();await rejected;active.reply({destinations:[{rail:"bitcoin",address:"old session"}]});
  }finally{lockWallet();}
});

for(const kind of ["unavailable","incomplete","invalid","unresolved","authority"] as const)
test(`explicit recovery classification crosses the worker RPC without blocking ordinary opening: ${kind}`,async()=>{
  const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",relays:["wss://a","wss://b"]};
  const active=await openingState(view);
  try{
    const audit=wallet.recovery(view.relays!);
    const rejected=assert.rejects(audit,error=>error instanceof RecoveryFailure&&error.issue.kind===kind&&error.issue.service==="backup.example"&&!error.message.includes("private"));
    active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"private ciphertext",recoveryIssue:{kind,service:"backup.example"}}});await rejected;
    const opening=wallet.prepare();active.reply({state:view});await opening;
    assert.deepEqual(active.messages.map(({command})=>command.method),["inspect","recovery","configure"]);
  }finally{lockWallet();}
});


test("wallet discovery cannot hold authenticated reservation restoration or force a duplicate retry",async()=>{
 const active=await openingState({connected:true,discoveryRequired:true,marketRecoveryRequired:true});
 try{
  const opening=wallet.prepare();
  active.reply({state:{status:"unlocked",connected:true,sessionActor:"session",discoveryRequired:true,marketRecoveryRequired:true}});await tick();
  const records=active.messages.find(message=>message.command.method==="restoreReservations")!;
  const scan=active.messages.find(message=>message.command.method==="discover")!;
  assert.ok(records);assert.ok(scan);
  active.onmessage?.({data:{id:records.id,result:{state:{status:"unlocked",connected:true,sessionActor:"session",discoveryRequired:true,marketRecoveryRequired:false,availableSats:"5000"}}}});
  await tick();
  const available:WalletState={status:"unlocked",connected:true,sessionActor:"session",discoveryRequired:true,marketRecoveryRequired:false,availableSats:"5000"};
  active.onmessage?.({data:{id:scan.id,error:"Financial wallet discovery is unavailable."}});
  await opening;
  assert.equal(active.messages.filter(message=>message.command.method==="restoreReservations").length,1);
  const retry=wallet.prepare();active.reply({state:available});await tick();
  assert.equal(active.messages.at(-1)!.command.method,"discover");
  active.reply({state:{...available,discoveryRequired:false}});await retry;
  assert.equal(active.messages.filter(message=>message.command.method==="restoreReservations").length,1);
 }finally{lockWallet();}
});

test("market preparation joins reservation admission but not held unrelated discovery",async()=>{
 const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",discoveryRequired:true,marketRecoveryRequired:true};
 const active=await openingState(view);try{
  const full=wallet.prepare();active.reply({state:view});await tick();
  const archive=active.messages.find(({command})=>command.method==="restoreReservations")!,discovery=active.messages.find(({command})=>command.method==="discover")!;
  const market=wallet.prepareMarketplace();active.onmessage?.({data:{id:archive.id,result:{state:{...view,marketRecoveryRequired:false}}}});await market;
  assert.equal(active.messages.filter(({command})=>command.method==="discover").length,1);
  active.onmessage?.({data:{id:discovery.id,result:{state:{...view,marketRecoveryRequired:false,discoveryRequired:false}}}});await full;
 }finally{lockWallet();}
});

test("successful empty backup checks do not admit spending or repeat on account-admission retry",async()=>{
 const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",marketRecoveryRequired:true,relays:["wss://a","wss://b"]};
 const active=await openingState(view);try{
  const opening=wallet.prepare();active.reply({state:view});await tick();
  active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"Unavailable",recoveryIssue:{kind:"unavailable"}}});await tick();
  active.reply({state:{...view,recoveryVerified:true}});await opening;
  const retry=wallet.prepare();active.reply({state:{...view,recoveryVerified:true}});await tick();
  active.onmessage?.({data:{id:active.messages.at(-1)!.id,error:"Unavailable",recoveryIssue:{kind:"unavailable"}}});await retry;
  assert.equal(active.messages.filter(m=>m.command.method==="recovery").length,1);
  assert.equal(active.messages.filter(m=>m.command.method==="restoreReservations").length,2);
 }finally{lockWallet();}
});

test("failed reservation admission stops contextual progress while discovery is held",async()=>{
 const view:WalletState={status:"unlocked",connected:true,sessionActor:"session",discoveryRequired:true,marketRecoveryRequired:true};
 const active=await openingState(view);try{
  const opening=wallet.prepare();active.reply({state:view});await tick();
  const archive=active.messages.find(m=>m.command.method==="restoreReservations")!,discovery=active.messages.find(m=>m.command.method==="discover")!;
  active.onmessage?.({data:{id:archive.id,error:"Bad coverage",recoveryIssue:{kind:"invalid"}}});await tick();
  await assert.rejects(wallet.prepareMarketplace(),error=>error instanceof RecoveryFailure&&error.issue.kind==="invalid");
  const retry=wallet.prepare(true);await tick();
  const config=active.messages.filter(m=>m.command.method==="configure").at(-1)!;
  active.onmessage?.({data:{id:config.id,result:{state:view}}});await tick();
  const retries=active.messages.filter(m=>m.command.method==="restoreReservations");
  assert.equal(retries.length,2);
  assert.equal(active.messages.filter(m=>m.command.method==="discover").length,1);
  const admitted={...view,marketRecoveryRequired:false};
  active.onmessage?.({data:{id:retries[1].id,result:{state:admitted}}});await tick();
  active.onmessage?.({data:{id:discovery.id,result:{state:{...admitted,discoveryRequired:false}}}});await Promise.all([opening,retry]);
 }finally{lockWallet();}
});


for(const available of [true,false])test(`logout terminates pending work before credential removal: lock ${available?'available':'held elsewhere'}`,async()=>{
 const nativeDB=globalThis.indexedDB,{IDBFactory}=await import('fake-indexeddb'),{encryptPhrase,installVault,loadVault}=await import('./vault');
 globalThis.indexedDB=new IDBFactory();
 const lockDescriptor=Object.getOwnPropertyDescriptor(navigator,'locks');let release!:()=>void;const held=new Promise<void>(r=>release=r);
 lockWallet();const opened=wallet.inspect(),active=WorkerFixture.instances.at(-1)!,account='47'.repeat(32);
 active.reply({state:{status:'unlocked',connected:true,accountID:account,sessionActor:'logout-owner'}});await opened;
 try{
  await installVault(await encryptPhrase('fixture hidden phrase','fixture-long-password',account),'new');
  Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(name:string,options:LockOptions,run:(lock:unknown)=>Promise<void>)=>{
   assert.equal(name,`arket.v2.wallet.mutinynet:arket-local-v1:${account}`);
   assert.equal(active.terminated,true);
   assert.equal(options.ifAvailable,undefined);
   assert.ok(options.signal instanceof AbortSignal);
   await held;
   if(!available)throw new DOMException('Timed out waiting for the writer.', 'TimeoutError');
   await run({});
  }}});
  const waiting=wallet.tradeIDs(),rejected=assert.rejects(waiting,/logged out/),before=WorkerFixture.instances.length;
  const result=wallet.logout();assert.equal(active.terminated,true);assert.equal(wallet.logout(),result);
  await assert.rejects(wallet.unlock('fixture-long-password'),/Logout is finishing/);assert.equal(WorkerFixture.instances.length,before);
  assert.equal((await loadVault())?.accountID,account);
  release();if(available){await result;assert.equal(await loadVault(),undefined);}else{await assert.rejects(result,{name:"TimeoutError"});assert.equal((await loadVault())?.accountID,account);}
  await rejected;
  active.onmessage?.({data:{state:{status:'unlocked',connected:true,accountID:account,sessionActor:'late'}}});
  await assert.rejects(wallet.tradeIDs(),/Unlock your wallet/);assert.equal(WorkerFixture.instances.length,before);
 }finally{release();lockWallet();if(lockDescriptor)Object.defineProperty(navigator,'locks',lockDescriptor);else Reflect.deleteProperty(navigator,'locks');globalThis.indexedDB=nativeDB;}
});

test("a rejected command cannot publish a stale wallet snapshot after relock",async()=>{
  lockWallet();
  try{
    const opening=wallet.inspect(),worker=WorkerFixture.instances.at(-1)!;
    worker.reply({state:{status:"unlocked",connected:true,sessionActor:"previous"}});
    await opening;
    const old=wallet.destination("previous"),id=worker.messages.at(-1)!.id;
    const rejected=assert.rejects(old,/Wallet locked/);
    wallet.lock();
    await rejected;
    const current=wallet.inspect();
    worker.reply({state:{status:"unlocked",connected:true,sessionActor:"current"}});
    await current;
    worker.onmessage?.({data:{id,error:"interrupted",state:{status:"unlocked",connected:false,sessionActor:"previous"}}});
    assert.equal(wallet.snapshot().sessionActor,"current");
    assert.equal(wallet.snapshot().connected,true);
  }finally{lockWallet();}
});

test("an unreadable worker reply releases waiting callers and permits a fresh worker",async()=>{
  lockWallet();
  const pending=wallet.inspect(),worker=WorkerFixture.instances.at(-1)!;
  const rejected=assert.rejects(pending,/wallet worker stopped/);
  try{
    worker.onmessageerror?.(new MessageEvent("messageerror"));
    assert.equal(worker.terminated,true);
    await rejected;
    const next=wallet.inspect(),replacement=WorkerFixture.instances.at(-1)!;
    assert.notEqual(worker,replacement);
    replacement.reply({state:{status:"locked",connected:false}});
    await next;
  }finally{
    if(!worker.terminated)worker.onerror?.({preventDefault(){}} as ErrorEvent);
    await rejected;
    lockWallet();
  }
});
