import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate} from "node:timers/promises";
import type {Trade} from "../protocol";
import type {ChatResult,WalletReply} from "../wallet/types";
import type {TradeDetails} from "./model";
import {chatScope,tradeChats,type ChatWallet} from "./trade-chat";

const trade={id:"one",state:"funded",maker:"alice",taker:"bob"} as Trade;
const details={generation:"original",locks:[{txid:"funding",vout:0}]} as TradeDetails;
const row=(id:string,actor="alice")=>({id,actor,text:id,pending:false});
const quiet:ChatWallet={markChatRead:async()=>({}),watchTradeChat:()=>()=>{},tradeChat:async()=>({messages:[]}),sendTradeChat:async()=>({id:"sent"})};

function deferred<T>(){
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}

function open(chats=tradeChats(),wallet=quiet,value=trade,terms=details,connected=true,actor="alice",session="wallet"){
  const scope=chatScope(value,terms,actor,session);
  const room=chats.open(scope,connected);
  const close=room.subscribe(()=>{});
  let received=0;
  const read={wallet,trade:value,admission:scope.admission,revision:0,connected,connecting:!connected,onMessage:()=>received++};
  return {...room,close,read,get received(){return received;}};
}

test("a refusal follows the signed message across rooms without overwriting a new draft",async()=>{
  const chats=tradeChats();
  const save=deferred<{id:string}>();
  let notify!:(result:ChatResult)=>void,sends=0;
  const wallet:ChatWallet={...quiet,watchTradeChat:listener=>{notify=listener;return ()=>{};},
    sendTradeChat:async()=>{sends++;return save.promise;}};
  const first=open(chats,wallet);
  first.observe(first.read);await setImmediate();
  first.edit("First");
  const sending=first.send();
  const local=first.snapshot();
  assert.equal(local.draft.text,"");
  assert.equal(local.messages.length,1);
  assert.equal(local.messages[0],local.draft.saving);
  assert.equal(local.messages[0].text,"First");
  first.edit("Second");
  assert.equal(first.snapshot().messages,local.messages);
  await first.send();
  assert.equal(sends,1);
  save.resolve({id:"a"});await sending;
  assert.equal(first.snapshot().draft.text,"Second");
  assert.equal(first.snapshot().draft.saving,undefined);
  assert.equal(first.snapshot().messages.length,1);
  assert.equal(first.snapshot().messages[0].id,"a");
  assert.equal(first.snapshot().messages[0].pending,true);
  first.close();
  const other=open(chats,wallet,{...trade,id:"two"});
  other.edit("Other room");
  notify({id:"a",trade:"two",status:"refused",message:"wrong trade"});
  notify({id:"wrong",trade:"one",status:"refused",message:"wrong id"});
  notify({id:"a",trade:"one",status:"refused",message:"Too long"});
  assert.deepEqual(other.snapshot().draft,{text:"Other room"});
  other.close();
  const back=open(chats,wallet);
  assert.equal(back.snapshot().draft.text,"Second");
  assert.equal(back.snapshot().draft.error,"Too long");
  assert.deepEqual(back.snapshot().messages,[]);
  back.restore("a");assert.equal(back.snapshot().draft.text,"Second");
  back.edit("");back.restore("a");
  assert.equal(back.snapshot().draft.text,"First");
  assert.deepEqual(back.snapshot().draft.refused,[]);
  back.close();
});

test("an early delivery and later transcript render a signed message exactly once",async()=>{
  const saved=deferred<{id:string}>();
  let reads=0,notify!:(result:ChatResult)=>void,stopped=0;
  const room=open(tradeChats(),{...quiet,
    tradeChat:async()=>({messages:++reads===1?[]:[row("sent")]}),
    watchTradeChat:listener=>{notify=listener;return ()=>{stopped++;};},
    sendTradeChat:async()=>{
      notify({id:"sent",trade:"one",status:"delivered"});
      notify({id:"other",trade:"one",status:"refused",message:"unrelated"});
      return saved.promise;
    },
  });
  room.observe(room.read);await setImmediate();
  assert.equal(stopped,1,"an empty outbox needs no listener");
  room.edit("sent");const send=room.send();
  saved.resolve({id:"sent"});await send;await setImmediate();
  assert.equal(reads,2);
  assert.equal(stopped,2);
  assert.deepEqual(room.snapshot().messages,[row("sent")]);
  assert.equal(room.snapshot().draft.text,"");
  room.close();
});

test("a reopened room can confirm a message before its save reply without clearing a new draft",async()=>{
  const chats=tradeChats(),save=deferred<{id:string}>();
  let reads=0,stopped=0;
  const wallet:ChatWallet={...quiet,
    tradeChat:async()=>({messages:++reads===1?[]:[row("sent")]}),
    watchTradeChat:()=>()=>{stopped++;},
    sendTradeChat:()=>save.promise,
  };
  const first=open(chats,wallet);
  first.observe(first.read);await setImmediate();
  first.edit("sent");
  const sending=first.send();
  first.close();
  const back=open(chats,wallet);
  back.observe(back.read);await setImmediate();
  back.edit("next");
  save.resolve({id:"sent"});await sending;
  assert.equal(stopped,2);
  assert.deepEqual(back.snapshot().messages,[row("sent")]);
  assert.equal(back.snapshot().draft.text,"next");
  back.close();
});

test("a verified transcript settles just its own pending send after a room reopens",async()=>{
  const chats=tradeChats(),listeners=new Set<(result:ChatResult)=>void>();
  const messages:ReturnType<typeof row>[]=[];
  const wallet:ChatWallet={...quiet,
    tradeChat:async()=>({messages:[...messages]}),
    watchTradeChat:listener=>{listeners.add(listener);return ()=>{listeners.delete(listener);};},
    sendTradeChat:async(_,text)=>({id:text}),
  };
  const room=open(chats,wallet);
  room.observe(room.read);await setImmediate();
  room.edit("first");await room.send();
  room.edit("second");await room.send();
  room.edit("draft");room.close();
  assert.equal(listeners.size,2);
  messages.push(row("first"));
  const reopened=open(chats,wallet);
  reopened.observe(reopened.read);await setImmediate();
  assert.equal(listeners.size,1);
  assert.deepEqual(reopened.snapshot().messages,[row("first"),{...row("second"),pending:true}]);
  for(const listener of listeners)listener({trade:trade.id,id:"second",status:"refused",message:"Closed"});
  assert.equal(listeners.size,0);
  assert.deepEqual(reopened.snapshot().messages,[row("first")]);
  assert.equal(reopened.snapshot().draft.text,"draft");
  assert.equal(reopened.snapshot().draft.refused?.[0].text,"second");
  reopened.close();
});

for(const early of [false,true])test(`a terminal refusal removes a local outbox row even if it races a refresh · early=${early}`,async()=>{
  const chats=tradeChats(),listeners=new Set<(result:ChatResult)=>void>();
  const page=deferred<WalletReply>();
  let reads=0;
  const wallet:ChatWallet={...quiet,
    watchTradeChat:listener=>{listeners.add(listener);return ()=>{listeners.delete(listener);};},
    tradeChat:async()=>++reads===1?{messages:[row("previous","bob")]}:page.promise,
  };
  const room=open(chats,wallet);
  room.observe(room.read);await setImmediate();
  assert.equal(listeners.size,0);
  room.edit("sent");await room.send();
  room.edit("new draft");
  room.observe({...room.read,revision:1});
  assert.equal(listeners.size,1);
  const refuse=()=>{
    for(const listener of listeners)listener({trade:trade.id,id:"sent",status:"refused",message:"Closed"});
  };
  if(early)refuse();
  page.resolve({messages:[{...row("sent"),pending:true,localOnly:true}]});await setImmediate();
  if(!early){
    assert.deepEqual(room.snapshot().messages.map(m=>m.id),["previous","sent"]);
    refuse();
  }
  assert.equal(listeners.size,0);
  assert.equal(reads,2);
  assert.deepEqual(room.snapshot().messages,[row("previous","bob")]);
  assert.equal(room.snapshot().draft.text,"new draft");
  assert.equal(room.snapshot().draft.refused?.[0].text,"sent");
  room.close();
  const back=open(chats,wallet);
  assert.deepEqual(back.snapshot().messages,[row("previous","bob")]);
  back.close();
});

test("restored sends share one listener and reconcile an early refusal, a hold and a verified send",async()=>{
  const chats=tradeChats(),listeners=new Set<(result:ChatResult)=>void>();
  const page=deferred<WalletReply>(),matched={...trade,state:"matched" as const};
  const queued={...row("held"),pending:true};
  const local=(id:string)=>({...row(id),pending:true,localOnly:true});
  let reads=0;
  const wallet:ChatWallet={...quiet,
    watchTradeChat:listener=>{listeners.add(listener);return ()=>{listeners.delete(listener);};},
    tradeChat:async()=>++reads===1?page.promise:{messages:[row("sent"),queued]},
  };
  const room=open(chats,wallet,matched);
  room.observe(room.read);
  for(const listener of listeners)listener({trade:trade.id,id:"lost",status:"refused",message:"Closed"});
  page.resolve({messages:[local("lost"),local("held"),local("sent")]});await setImmediate();
  assert.equal(room.snapshot().draft.error,"Closed");
  assert.equal(room.snapshot().draft.text,"lost");
  assert.deepEqual(room.snapshot().messages.map(m=>m.id),["held","sent"]);
  assert.equal(listeners.size,1);
  room.close();
  const back=open(chats,wallet,matched);
  for(const listener of listeners)listener({trade:trade.id,id:"held",status:"held"});
  back.observe(back.read);await setImmediate();
  assert.equal(listeners.size,0);
  assert.equal(back.snapshot().draft.pending?.length,0);
  assert.deepEqual(back.snapshot().messages,[row("sent"),queued]);
  back.close();
});

test("a failed save retains the text and a retry only clears the original draft",async()=>{
  let failed=true;
  const room=open(tradeChats(),{...quiet,sendTradeChat:async()=>{
    if(failed)throw Error("Storage unavailable");
    return {id:"ok"};
  }});
  room.observe(room.read);await setImmediate();
  room.edit("Keep me");
  assert.equal(await room.send(),"failed");
  assert.equal(room.snapshot().draft.text,"Keep me");
  assert.equal(room.snapshot().draft.saving,undefined);
  assert.deepEqual(room.snapshot().messages,[]);
  failed=false;
  // The next draft may intentionally contain exactly the same words.
  const sent=room.send();room.edit("Keep me");await sent;
  assert.equal(room.snapshot().draft.text,"Keep me");
  assert.equal(room.snapshot().draft.error,undefined);
  room.close();
});

test("a failed local save can be retried once alongside a newer draft after reopening",async()=>{
  const chats=tradeChats(),save=deferred<void>();
  const sends:string[]=[];
  const wallet:ChatWallet={...quiet,sendTradeChat:async(_,text)=>{
    sends.push(text);
    if(sends.length===1){await save.promise;throw Error("Storage unavailable");}
    return {id:"signed"};
  }};
  const first=open(chats,wallet);
  first.observe(first.read);await setImmediate();
  first.edit("First");
  const sending=first.send();
  first.close();
  const back=open(chats,wallet);
  back.observe(back.read);await setImmediate();
  assert.equal(back.snapshot().messages[0].text,"First");
  back.edit("Second");
  save.resolve();await sending;
  assert.equal(back.snapshot().draft.text,"Second");
  assert.deepEqual(back.snapshot().messages,[]);
  const refused=back.snapshot().draft.refused!;
  assert.equal(refused[0].text,"First");
  await Promise.all([back.send(refused[0].id),back.send(refused[0].id)]);
  await back.send(refused[0].id);
  assert.deepEqual(sends,["First","First"]);
  assert.equal(back.snapshot().draft.text,"Second");
  assert.equal(back.snapshot().draft.error,undefined);
  assert.deepEqual(back.snapshot().draft.refused,[]);
  assert.deepEqual(back.snapshot().messages,[{id:"signed",actor:"alice",text:"First",pending:true}]);
  back.close();
});

test("only two recently read rooms can reopen a verified live cursor, with at most 100 rows",async()=>{
  const chats=tradeChats();
  const wallet:ChatWallet={...quiet,tradeChat:async()=>({messages:Array.from({length:105},(_,i)=>row(String(i)))})};
  for(const id of ["old","two","one"]){
    const room=open(chats,wallet,{...trade,id});
    room.observe(room.read);await setImmediate();
    room.edit("private");
    room.close();
  }
  const restored=open(chats,wallet);
  assert.equal(restored.snapshot().messages.length,100);
  assert.equal(restored.snapshot().messages[0].id,"5");
  assert.equal(restored.snapshot().draft.text,"private");
  restored.close();
  const old=open(chats,wallet,{...trade,id:"old"});
  assert.equal(old.snapshot().loaded,false);
  assert.equal(old.snapshot().draft.text,"private");
  old.close();
  const offline=open(chats,wallet,trade,details,false);
  assert.equal(offline.snapshot().loaded,false);
  offline.close();
  for(const separate of [
    open(chats,wallet,trade,{...details,generation:"next"}),
    open(chats,wallet,trade,details,true,"bob"),
    open(chats,wallet,trade,details,true,"alice","another"),
    open(tradeChats(),wallet),
  ]){
    assert.equal(separate.snapshot().draft.text,"");
    assert.equal(separate.snapshot().loaded,false);
    separate.close();
  }
});

for(const outcome of ["ready","failed","superseded","closed"] as const)
test(`Send during a funding update waits for the same conversation: ${outcome}`,async()=>{
  const check=deferred<WalletReply>(),sent:Trade[]=[];
  const room=open(tradeChats(),{...quiet,
    tradeChat:async t=>{
      if(t.state!=="funded")return {messages:[]};
      const reply=await check.promise;
      if(outcome==="failed")throw new Error("admission refused");
      return reply;
    },
    sendTradeChat:async(t,text)=>{assert.equal(text,"First");sent.push(t);return {id:"sent"};},
  },{...trade,state:"matched"});
  room.observe(room.read);room.edit("First");
  await room.send();
  assert.equal(room.snapshot().draft.text,"First","the initial read is still required");
  await setImmediate();
  room.observe({...room.read,trade,admission:"funded"});
  const saving=room.send();
  await room.send();
  assert.equal(room.snapshot().draft.saving?.text,"First");
  assert.deepEqual(sent,[]);
  room.edit("Second");
  if(outcome==="superseded")room.observe({...room.read,admission:"newer"});
  if(outcome==="closed")room.observe();
  check.resolve({messages:[]});
  await saving;
  assert.deepEqual(sent,outcome==="ready"?[trade]:[]);
  const draft=room.snapshot().draft;
  assert.equal(draft.saving,undefined);
  assert.equal(draft.text,"Second");
  assert.equal(draft.refused?.[0]?.text,outcome==="ready"?undefined:"First");
  room.close();
});

test("only current admission advances the cursor, and frozen chat reads the complete transcript",async()=>{
  const chats=tradeChats();
  const reads:[string|undefined,boolean|undefined][]=[];
  const stale=deferred<WalletReply>();
  const wallet:ChatWallet={...quiet,tradeChat:async(_,after,admissionOnly)=>{
    reads.push([after,admissionOnly]);
    if(reads.length===2)return stale.promise;
    return {messages:[row(reads.length===1?"start":"current","bob")]};
  }};
  const room=open(chats,wallet);
  room.observe(room.read);await setImmediate();
  room.edit("draft");
  const changed={...room.read,admission:"renewed"};
  room.observe(changed);
  room.observe({...changed,revision:1,admission:"newer"});
  await setImmediate();
  stale.resolve({messages:[row("stale","bob")]});await setImmediate();
  assert.deepEqual(room.snapshot().messages,[row("start","bob"),row("current","bob")]);
  assert.equal(room.snapshot().admission,"newer");
  assert.equal(room.received,1);
  await room.send();
  assert.equal(room.snapshot().messages.at(-1)?.pending,true);
  room.close();
  const frozen=open(chats,wallet,{...trade,state:"disputed"},{...details,disputeTranscriptDigest:"frozen"});
  assert.deepEqual(frozen.snapshot().messages,[]);
  frozen.observe(frozen.read);await setImmediate();
  assert.deepEqual(frozen.snapshot().messages,[row("current","bob")]);
  assert.deepEqual(reads,[[undefined,false],["start",true],["start",false],[undefined,false]]);
  frozen.close();
});

test("connection during the first read is covered, real hints coalesce, and hiding cancels retry",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const first=deferred<WalletReply>();
  let reads=0;
  const room=open(tradeChats(),{...quiet,tradeChat:async()=>{
    if(++reads===1)return first.promise;
    if(reads<=3)throw Error("connection lost");
    return {messages:[row("later","bob")]};
  }},trade,details,false);
  room.observe(room.read);
  const connected={...room.read,connecting:false,connected:true};
  room.observe(connected);
  first.resolve({messages:[row("first")]});await setImmediate();
  assert.equal(reads,1);
  room.observe({...connected,revision:1});await setImmediate();
  assert.ok(room.snapshot().error);
  t.mock.timers.tick(499);assert.equal(reads,2);
  t.mock.timers.tick(1);await setImmediate();assert.equal(reads,3);
  room.observe();
  t.mock.timers.tick(10000);await setImmediate();assert.equal(reads,3);
  room.observe(connected);await setImmediate();
  assert.equal(reads,4);
  assert.equal(room.snapshot().error,"");
  assert.equal(room.received,0);
  room.close();
});

test("a late read after closing a room cannot replace the re-opened transcript",async()=>{
  const chats=tradeChats();
  const held=deferred<WalletReply>();
  const first=open(chats,{...quiet,tradeChat:()=>held.promise});
  first.observe(first.read);first.close();
  const second=open(chats,{...quiet,tradeChat:async()=>({messages:[row("current")]})});
  second.observe(second.read);await setImmediate();second.close();
  held.resolve({messages:[row("old")]});await setImmediate();
  const third=open(chats);
  assert.deepEqual(third.snapshot().messages,[row("current")]);
  third.close();
});

test("a hidden read cannot settle a later request with identical view inputs",async()=>{
  const stale=deferred<WalletReply>(),fresh=deferred<WalletReply>();
  let reads=0;
  const chats=tradeChats();
  const room=open(chats,{...quiet,tradeChat:()=>++reads===1?stale.promise:fresh.promise});
  room.observe(room.read);
  room.observe();
  room.observe(room.read);
  stale.resolve({messages:[row("stale")],escrowCheck:{at:100}});await setImmediate();
  assert.equal(room.snapshot().loaded,false);
  assert.equal(room.snapshot().escrowCheck,undefined);
  fresh.resolve({messages:[row("fresh")],escrowCheck:{at:200}});await setImmediate();
  assert.deepEqual(room.snapshot().messages,[row("fresh")]);
  assert.deepEqual(room.snapshot().escrowCheck,{trade,at:200});
  room.close();
  const reopened=open(chats);
  assert.deepEqual(reopened.snapshot().messages,[row("fresh")]);
  assert.equal(reopened.snapshot().escrowCheck,undefined,"cached messages cannot attest to escrow");
  reopened.close();
});

test("a new trade revision updates the next send without a redundant chat read",async()=>{
  let reads=0,sent:Trade|undefined;
  const room=open(tradeChats(),{...quiet,
    tradeChat:async()=>{reads++;return {messages:[row("first")]};},
    sendTradeChat:async current=>{sent=current;return {id:"second"};},
  });
  room.observe(room.read);await setImmediate();
  const newer={...trade,revision:"9007199254740994"};
  room.observe({...room.read,trade:newer});
  room.edit("second");await room.send();
  assert.equal(reads,1);
  assert.equal(sent,newer);
  room.close();
});

for(const pending of [false,true])test(`a new payout on the same outputs refreshes just the escrow check · pending=${pending}`,async()=>{
  const first=deferred<WalletReply>(),calls:[string|undefined,boolean|undefined][]=[];
  const original={...trade,revision:"8",details:'{"readinessProof":{}}'};
  const replacement={...original,revision:"9",details:'{"payout":{}}'};
  const room=open(tradeChats(),{...quiet,tradeChat:async(current,after,admissionOnly)=>{
    calls.push([after,admissionOnly]);
    if(current===original)return first.promise;
    assert.equal(current,replacement);
    return {escrowCheck:{at:200}};
  }},original);
  room.observe(room.read);
  if(pending)room.observe({...room.read,trade:replacement});
  first.resolve({messages:[row("first")]});await setImmediate();
  if(!pending)room.observe({...room.read,trade:replacement});
  await setImmediate();
  room.observe({...room.read,trade:{...replacement,event_seq:"15"}});
  await setImmediate();
  assert.deepEqual(calls,[[undefined,false],["first",true]]);
  assert.deepEqual(room.snapshot().messages,[row("first")]);
  assert.deepEqual(room.snapshot().escrowCheck,{trade:replacement,at:200});
  room.close();
});

test("new locks preserve a forced transcript refresh even without a revision hint",async()=>{
  const chats=tradeChats(),held=deferred<WalletReply>();
  const reads:[string|undefined,boolean|undefined][]=[];
  let delivered!:(result:ChatResult)=>void;
  const wallet:ChatWallet={...quiet,
    tradeChat:async(_,cursor,admissionOnly)=>{
      reads.push([cursor,admissionOnly]);
      if(reads.length===2)return held.promise;
      return {messages:[row(reads.length===1?"first":"outgoing")]};
    },
    watchTradeChat:listener=>{delivered=listener;return ()=>{};},
    sendTradeChat:async()=>({id:"outgoing"}),
  };
  const room=open(chats,wallet);
  room.observe(room.read);await setImmediate();
  room.edit("outgoing");await room.send();
  delivered({trade:trade.id,id:"outgoing",status:"delivered"});
  const changed={...details,locks:details.locks.map(lock=>({...lock,txid:"renewed"}))};
  const scope=chatScope(trade,changed,"alice","wallet");
  room.observe({...room.read,admission:scope.admission});await setImmediate();
  held.resolve({messages:[row("stale")]});await setImmediate();
  assert.deepEqual(reads,[[undefined,false],["first",false],["first",false]]);
  assert.deepEqual(room.snapshot().messages,[row("first"),row("outgoing")]);
  room.close();
  const reopened=open(chats,wallet,trade,changed);
  assert.deepEqual(reopened.snapshot().messages,[row("first"),row("outgoing")]);
  reopened.close();
});

for(const release of [true,false])test(`a queued seller message stays private until ${release?"release":"cancellation"} and never moves the cursor`,async()=>{
  const cursors:(string|undefined)[]=[];
  let notify!:(result:ChatResult)=>void;
  const room=open(tradeChats(),{...quiet,
    watchTradeChat:onResult=>{notify=onResult;return ()=>{};},
    tradeChat:async(_,after)=>{
      cursors.push(after);
      if(!after)return {messages:[row("previous","bob")]};
      if(cursors.length===2)return {messages:[{...row("sent"),pending:true}]};
      return {messages:release?[row("sent")]:[],chatReads:{read:release?["sent"]:[],seen:[]}};
    },
  },{...trade,state:"matched"});
  room.observe(room.read);await setImmediate();
  room.edit("sent");await room.send();
  notify({id:"sent",trade:trade.id,status:"held"});
  await setImmediate();
  assert.equal(room.snapshot().messages.at(-1)?.pending,true);
  assert.equal(room.snapshot().draft.pending?.length??0,0);
  room.observe({...room.read,trade:{...trade,state:release?"funded":"cancelling"},admission:"updated"});
  await setImmediate();
  assert.deepEqual(cursors,[undefined,"previous","previous"]);
  assert.deepEqual(room.snapshot().messages,[row("previous","bob"),...(release?[{...row("sent"),read:true}]:[])]);
  room.close();
});

test("a hold acknowledged while away can expire before its first snapshot without dropping other sends",async()=>{
  const chats=tradeChats(),matched={...trade,state:"matched" as const};
  const listeners=new Set<(result:ChatResult)=>void>();
  const wallet:ChatWallet={...quiet,
    watchTradeChat:listener=>{listeners.add(listener);return ()=>{listeners.delete(listener);};},
    sendTradeChat:async(_,text)=>({id:text}),
  };
  const room=open(chats,wallet,matched);
  room.observe(room.read);await setImmediate();
  room.edit("held");await room.send();
  room.edit("unsent");await room.send();
  room.close();
  for(const listener of listeners)listener({trade:trade.id,id:"held",status:"held"});
  const back=open(chats,wallet,matched);
  assert.deepEqual(back.snapshot().messages.map(m=>m.id),["held","unsent"]);
  back.observe(back.read);await setImmediate();
  assert.deepEqual(back.snapshot().messages,[{...row("unsent"),pending:true}]);
  assert.equal(listeners.size,1);
  back.close();
});

test("a private queue expiring without a trade hint removes held messages in one read",async()=>{
  let reads=0;
  const room=open(tradeChats(),{...quiet,tradeChat:async()=>({messages:++reads===1?
    [row("delivered","bob"),{...row("held"),pending:true}]:[]})},{...trade,state:"matched"});
  room.observe({...room.read,canQueue:true});await setImmediate();
  assert.equal(room.snapshot().messages.length,2);
  room.observe({...room.read,canQueue:false});await setImmediate();
  room.observe({...room.read,canQueue:false});await setImmediate();
  assert.equal(reads,2);
  assert.deepEqual(room.snapshot().messages,[row("delivered","bob")]);
  room.close();
});

test("read receipts only acknowledge visible incoming IDs, coalesce in flight and never imply earlier reads",async()=>{
  const done=deferred<WalletReply>(),batches:string[][]=[];
  let reads=0;
  const room=open(tradeChats(),{...quiet,
    markChatRead:async(_,ids)=>{batches.push(ids);return done.promise;},
    tradeChat:async()=>++reads===1?{messages:[row("older","bob"),row("mine"),row("visible","bob")]}:
      {messages:[],chatReads:{read:["mine"],seen:["visible"]}},
  });
  room.observe(room.read);await setImmediate();
  room.markRead(["visible","mine","visible","unknown"]);
  room.markRead(["visible"]);
  done.resolve({});await setImmediate();
  room.markRead(["visible"]);
  room.observe({...room.read,revision:1});await setImmediate();
  assert.deepEqual(batches,[["visible"]]);
  const [older,mine,visible]=room.snapshot().messages;
  assert.equal(older.seen,undefined);
  assert.equal(mine.read,true);
  assert.equal(visible.seen,true);
  room.close();
  room.markRead(["older"]);
  assert.equal(batches.length,1);
});
