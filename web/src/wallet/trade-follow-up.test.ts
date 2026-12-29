import {setImmediate} from "node:timers/promises";
import test from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import {escrowRenewalPolicy,type TradeDetails} from "../trade/model";
import {COORDINATOR,NETWORK,type Trade} from "../protocol";
import {writeCommand} from "../trade/storage";
import {LAB_TIME,labFixture,labRate,type SceneID} from "../dev/trade-scenes";
import {ownedTrades} from "../trade/owned-trades";
import {participantRole} from "../trade/lifecycle";
import {followUpFor,syncOwner} from "../trade/follow-up";
import {FinancialBusy,PairingObservationPending,TradeFundsUnavailable} from "./types";
import {failedTradeProgress,retainTradeFeedback,tradeFollowUp,tradeRetention} from "./trade-follow-up";

const trade=(id:string,revision:string)=>({id,revision,state:"matched"} as Trade);

// Previous screen, current screen, and the only background work allowed on
// a clean unlock. Adding a trade state requires choosing its recovery rules.
const reopenCases={
  draft:["draft","draft",false],
  listed:["paused","listed",false],
  paused:["listed","paused",false],
  withdrawing:["listed","withdrawing",false],
  withdrawn:["withdrawing","withdrawn",false],
  matched:["listed","matched",true],
  funded:["seller-funded","funded",false],
  payment_sent:["funded","payment_sent",false],
  releasing:["payment_sent","releasing",true],
  completed:["releasing","completed",false],
  cancelling:["funded","cancel-requested",false],
  refunding:["cancel-requested","refunding",true],
  refunded:["refunding","refunded",false],
  disputed:["funded","disputed",false],
  adjudicating:["ruling-buyer","adjudicating",false],
  resolved:["adjudicating","resolved",false],
} satisfies Record<Trade["state"],[SceneID,SceneID,boolean]>;

for(const [state,[prior,scene,check]] of Object.entries(reopenCases)){
  test(`reconnect to ${state} ignores delayed replies and duplicate notifications`,async()=>{
    const rate=labRate("USD",LAB_TIME);
    for(const maker of ["buyer","seller"] as const)for(const viewer of ["buyer","seller"] as const){
      const {trade:before}=labFixture({scene:prior,maker,viewer},undefined,rate);
      const {trade:next,actor}=labFixture({scene,maker,viewer},undefined,rate);
      const current={...next,revision:"2"};
      assert.equal(current.state,state);
      const queue:(()=>Promise<void>)[]=[],calls:Trade[]=[],saved:Trade[]=[];
      const worker=tradeFollowUp({busy:()=>false,role:t=>participantRole(t,actor),enqueue:work=>queue.push(work),
        failed:(_,error)=>{throw error;},sync:async value=>{calls.push(value);return value;}});
      const projection=ownedTrades({publish:()=>{},notifyWorker:async value=>worker.observe(value),
        cacheWorker:async values=>{saved.push(...values);}});
      try{
        projection.apply("cache",[before]);
        projection.apply("page",[{...current,details:undefined}]);
        projection.apply("detail",[before]);
        assert.equal(projection.confirmed(current.id,current.state),false);
        assert.equal(queue.length,0);
        projection.apply("detail",[current]);
        for(const source of ["cache","active","page","recent","detail"] as const){
          assert.equal(projection.apply(source,[before]),false);
          projection.recipientHint(before);
          assert.equal(projection.choose(before),current);
          assert.ok(projection.confirmed(current.id,current.state,current.revision));
          assert.equal(projection.apply(source,[current]),false);
          projection.retry();
        }
        assert.equal(queue.length,Number(check));
        if(check)await queue.shift()!();
        projection.apply("active",[current]);
        await Promise.resolve();
        assert.deepEqual(calls,check?[current]:[]);
        assert.deepEqual(saved,[current]);
        assert.equal(queue.length,0);
        assert.equal(worker.pendingTrade(current.id),undefined);
      }finally{worker.close();}
    }
  });
}

test("only the maker resumes an approved listing withdrawal without a trade room",async()=>{
  for(const maker of ["buyer","seller"] as const){
    const other=maker==="buyer"?"seller":"buyer";
    const approval={outcome:"withdrawal",released:{},releaseConsent:{command:{action:"withdraw",actor:"owner"}}};
    const current={...trade("offer","4"),state:"withdrawing" as const,maker_role:maker,maker:"owner",details:JSON.stringify(approval)};
    assert.equal(followUpFor(current).notify,true);
    assert.equal(syncOwner(current,maker),"worker");
    assert.equal(followUpFor(current,other).action,undefined);
    for(const change of [{released:undefined},{expiryReturn:{}},{releaseConsent:undefined},
      {releaseConsent:{command:{action:"withdraw",actor:"other"}}}]){
      assert.equal(followUpFor({...current,details:JSON.stringify({...approval,...change})},maker).action,undefined);
    }
    for(const source of ["reply","unlock"]){
      const queue:(()=>Promise<void>)[]=[],calls:Trade[]=[];
      const worker=tradeFollowUp({busy:()=>false,role:()=>maker,enqueue:work=>queue.push(work),
        failed:(_,error)=>{throw error;},sync:async t=>{calls.push(t);return t;}});
      try{
        if(source==="reply")worker.update(current,"withdraw");
        else worker.observe(current);
        worker.observe(current);
        assert.equal(queue.length,1);
        await queue.shift()!();
        assert.deepEqual(calls,[current]);
        assert.equal(queue.length,0);
      }finally{worker.close();}
    }
  }
});

test("only authenticated details wake the buyer for an uncovered payout without a renewal deadline",async()=>{
  const locks=[0,1].map(vout=>({txid:"renewed",vout,role:vout?"taker_bond":"maker_bond",value:5000,script:"ab"}));
  const d={locks,paymentReadyAt:1,readinessRenewal:{},readinessProof:{},renewal:{command:{payload:JSON.stringify({locks})}}};
  for(const maker_role of ["buyer","seller"] as const)for(const actor of ["alice","bob","unrelated"]){
    const current:Trade={...trade("sale","7"),state:"funded",maker_role,maker:"alice",taker:"bob",details:JSON.stringify(d)};
    const queue:(()=>Promise<void>)[]=[],calls:Trade[]=[];
    const worker=tradeFollowUp({busy:()=>false,role:t=>participantRole(t,actor),enqueue:work=>queue.push(work),
      failed:(_,error)=>{throw error;},sync:async value=>{calls.push(value);return value;}});
    const projection=ownedTrades({publish:()=>{},notifyWorker:async value=>worker.observe(value)});
    try{
      projection.apply("cache",[current]);
      projection.apply("page",[{...current,details:undefined}]);
      assert.equal(queue.length,0);
      projection.apply("active",[current]);
      projection.apply("detail",[current]);
      while(queue.length)await queue.shift()!();
      assert.deepEqual(calls,participantRole(current,actor)==="buyer"?[current]:[]);
    }finally{worker.close();}
  }
});

function terminal(){
  return {...trade(crypto.randomUUID(),"8"),state:"completed" as const,maker_role:"seller" as const,maker:"seller-actor",taker:"buyer-actor",details:"{}"};
}
function saveCommand(row:Trade,action:string,actor=row.maker,status:"pending"|"done"="pending"){
  return writeCommand({id:[row.id,actor,action].join(":"),status,
    signed:{command:{network:NETWORK,coordinator:COORDINATOR,trade_id:row.id,actor,action}}},()=>{});
}

for(const action of ["prepared","complete"])test(`cold trade details find only the actor's pending ${action} command`,async()=>{
  const interrupted=terminal(),other=terminal(),calls:string[]=[];
  await saveCommand(other,action,other.taker);
  await saveCommand(other,action,other.maker,"done");
  await saveCommand(other,"chat");
  await saveCommand(interrupted,action);
  const worker=tradeFollowUp({role:()=>"seller",busy:()=>false,enqueue:work=>{void work();},
    failed:(_,error)=>{throw error;},sync:async value=>{
      calls.push(value.id);await saveCommand(value,action,value.maker,"done");return value;
    }});
  const notices:Promise<void>[]=[];
  const projection=ownedTrades({publish:()=>{},notifyWorker:async value=>{
    const notice=Promise.resolve(worker.observe(value));
    notices.push(notice);await notice;
  }});
  try{
    projection.apply("cache",[other,interrupted]);
    projection.apply("page",[{...interrupted,details:undefined}]);
    assert.equal(notices.length,0);
    projection.apply("detail",[other,interrupted]);
    await Promise.all([...notices,worker.observe(interrupted)]);
    await worker.observe(interrupted);
    assert.deepEqual(calls,[interrupted.id]);
    assert.equal(worker.pendingTrade(interrupted.id),undefined);
  }finally{worker.close();}
});

test("a newer observation shares a pending receipt lookup and a busy wallet defers its check",async()=>{
  const done=terminal(),newer={...done,revision:"9"},queue:(()=>Promise<void>)[]=[],calls:Trade[]=[];
  await saveCommand(done,"prepared");
  await saveCommand(done,"complete");
  let busy=true;
  const worker=tradeFollowUp({role:()=>"seller",busy:()=>busy,enqueue:work=>queue.push(work),
    failed:(_,error)=>{throw error;},sync:async value=>{calls.push(value);return value;}});
  try{
    await Promise.all([worker.observe(done),worker.observe(newer),worker.observe(done)]);
    assert.equal(queue.length,0);
    assert.equal(worker.pendingTrade(done.id),newer);
    busy=false;worker.wake();
    await queue.shift()!();
    assert.deepEqual(calls,[newer]);
    assert.equal(queue.length,0);
  }finally{worker.close();}
});

test("direct readers wait for the newest receipt check when an older attempt falls behind",async()=>{
  const done=terminal(),newer={...done,revision:"9"},calls:Trade[]=[];
  await saveCommand(done,"complete");
  const queue:(()=>Promise<void>)[]=[];
  let ready!:()=>void;
  const admitted=new Promise<void>(resolve=>{ready=resolve;});
  const worker=tradeFollowUp({role:()=>"seller",busy:()=>false,enqueue:work=>{queue.push(work);ready();},
    failed:(_,error)=>{throw error;},sync:async value=>{calls.push(value);return value;}});
  try{
    const first=worker.observe(done);
    await admitted;
    const attempt=queue.shift()!();
    const second=worker.observe(newer);
    assert.equal(second,first);
    let settled=false;
    void first!.then(()=>{settled=true;});
    await attempt;
    await setImmediate();
    assert.equal(settled,false);
    await queue.shift()!();
    await first;
    assert.deepEqual(calls,[done,newer]);
    assert.equal(queue.length,0);
  }finally{worker.close();}
});

test("a slow receipt check stays queued after the direct read times out",async t=>{
  const done=terminal();
  await saveCommand(done,"prepared");
  t.mock.timers.enable({apis:["setTimeout"]});
  let ready!:()=>void;
  const admitted=new Promise<void>(resolve=>{ready=resolve;});
  const queue:(()=>Promise<void>)[]=[];
  const worker=tradeFollowUp({role:()=>"seller",busy:()=>false,enqueue:work=>{queue.push(work);ready();},
    failed:(_,error)=>{throw error;},sync:async value=>value});
  try{
    const read=worker.observe(done);
    await admitted;
    t.mock.timers.tick(10_000);
    await read;
    assert.equal(worker.pendingTrade(done.id),done);
    await queue.shift()!();
    assert.equal(worker.pendingTrade(done.id),undefined);
  }finally{worker.close();}
});

test("a closed session cannot admit a late receipt lookup or hold a one-shot reader",async()=>{
  const done=terminal();
  await saveCommand(done,"complete");
  for(const queued of [false,true]){
    let ready!:()=>void;
    const admitted=new Promise<void>(resolve=>{ready=resolve;});
    const queue:(()=>Promise<void>)[]=[];
    const worker=tradeFollowUp({role:()=>"seller",busy:()=>false,enqueue:work=>{queue.push(work);ready();},
      failed:()=>assert.fail(),sync:()=>assert.fail("closed worker checked receipts")});
    const read=worker.observe(done);
    if(queued)await admitted;
    worker.close();
    await read;
    assert.equal(queue.length,Number(queued));
    if(queued)await queue.shift()!();
  }
});

test("a summary between details preserves the worker's last outstanding receipt check",async()=>{
  const queue:(()=>Promise<void>)[]=[],calls:string[]=[],notices:string[]=[];
  const worker=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),
    failed:(_,error)=>{throw error;},sync:async value=>{calls.push(value.revision);return value;}});
  const projection=ownedTrades({publish:()=>{},notifyWorker:async value=>{notices.push(value.revision);worker.observe(value);}});
  try{
    projection.apply("detail",[{...trade("sale","1"),details:"{}"}]);
    projection.apply("page",[{...trade("sale","2"),state:"funded"}]);
    projection.apply("detail",[{...trade("sale","2"),state:"funded",details:"{}"}]);
    projection.apply("detail",[{...trade("sale","3"),state:"payment_sent",details:"{}"}]);
    while(queue.length)await queue.shift()!();
    assert.deepEqual(notices,["1","2"]);
    assert.deepEqual(calls,["2"]);
  }finally{worker.close();}
});

test("a confirmed early return wakes both projections but only its owner claims standing",async()=>{
  for(const actor of ["alice","bob"]){
    const notices:string[]=[],claims:string[]=[];
    const owner=tradeRetention({capture:()=>()=>true,actor:()=>actor,
      retainContext:async()=>{},recover:async()=>{throw Error("No preparation to recover");},
      claim:async value=>{claims.push(value.revision);}});
    const projection=ownedTrades({publish:()=>{},notifyWorker:async value=>{
      notices.push(value.revision);owner.observe(value);
    }});
    const returned=(revision:string,returns:Record<string,{observed:string}>):Trade=>({
      ...trade("sale",revision),maker:"alice",taker:"bob",state:"refunding",
      details:JSON.stringify({generation:"one",outcome:"early_refund",earlyCancellation:{returns}}),
    });
    try{
      projection.apply("detail",[returned("1",{})]);
      projection.apply("detail",[returned("2",{alice:{observed:"first"}})]);
      await owner.retain("sale");
      assert.deepEqual(notices,["2"]);
      assert.deepEqual(claims,actor==="alice"?["2"]:[]);
      projection.apply("detail",[returned("3",{alice:{observed:"first"},bob:{observed:"second"}})]);
      await owner.retain("sale");
      assert.deepEqual(notices,["2","3"]);
      assert.deepEqual(claims,actor==="alice"?["2"]:["3"]);
      assert.equal(owner.flush(false),true);
    }finally{owner.close();}
  }
});

test("other trades cannot replace a pending trade's feedback or retain its signed trade payload",()=>{
  let feedback=retainTradeFeedback(undefined,{id:"first",stage:"Securing your contribution",pending:true,trade:trade("first","1")});
  for(let i=0;i<25;i++)feedback=retainTradeFeedback(feedback,{id:`other-${i}`,stage:"Checked trade",pending:false});
  assert.deepEqual(feedback.first,{id:"first",stage:"Securing your contribution",pending:true,phase:"matched",revision:"1"});
  assert.equal(Object.keys(feedback).length,17);
  feedback=retainTradeFeedback(feedback,{id:"first",stage:"Checking your trade",pending:false,error:"Continue your saved action"});
  assert.equal(feedback.first.error,"Continue your saved action");
  assert.equal(feedback.first.pending,false);
});

test("an admission retry keeps locking until the new deposit replaces it, while a fresh approval starts over",()=>{
  const start={id:"draft",stage:"Checking your funds…",intent:"publish",phase:"draft",revision:"1",pending:true,funding:true} as const;
  const prepared={...start,stage:"Locking your deposit…",milestone:"prepared",depositID:"first"} as const;
  const locking=retainTradeFeedback(retainTradeFeedback(undefined,start),prepared);
  assert.equal(retainTradeFeedback(locking,start),locking);
  const replacement=retainTradeFeedback(locking,{...prepared,depositID:"second"});
  assert.equal(replacement.draft.depositID,"second");
  const stopped=retainTradeFeedback(replacement,{...start,pending:false,error:"Refused"});
  assert.equal(retainTradeFeedback(stopped,start).draft.stage,start.stage);
});

test("one action stays visible through funding and receipt changes without stale or duplicate updates",()=>{
  const step={id:"sale",stage:"Securing your trade…",intent:"secure" as const,pending:true};
  const first=retainTradeFeedback(undefined,{...step,trade:trade(step.id,"9"),funding:true});
  const advanced=retainTradeFeedback(first,{...step,trade:trade(step.id,"10"),funding:true});
  assert.equal(advanced.sale.revision,"10");
  assert.equal(retainTradeFeedback(advanced,{...step,trade:trade(step.id,"10"),funding:true}),advanced);
  assert.equal(retainTradeFeedback(advanced,{...step,pending:false,trade:trade(step.id,"9")}),advanced);
  assert.equal(retainTradeFeedback(advanced,{...step,revision:"9",error:"Late failure"}),advanced);
  const approved=retainTradeFeedback(advanced,step);
  assert.deepEqual(approved.sale,{...step,phase:"matched",revision:"10"});
  const settled=retainTradeFeedback(approved,{id:step.id,stage:"Payout approved",pending:false,trade:{...trade(step.id,"11"),state:"funded"}});
  assert.equal(settled.sale.intent,"secure");
  assert.equal(settled.sale.pending,false);
  assert.equal(retainTradeFeedback(settled,{...step,revision:"10"}),settled);
});

test("the newest queued trade rejects older foreground snapshots before the follow-up starts",()=>{
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>true,enqueue:()=>assert.fail(),sync:async t=>t,failed:()=>assert.fail()});
  const step={id:"sale",stage:"Securing your trade…",pending:true};
  try{
    session.observe(trade(step.id,"10"));
    assert.equal(session.acceptProgress({...step,revision:"9"}),false);
    assert.equal(session.acceptProgress({...step,trade:trade(step.id,"9")}),false);
    assert.equal(session.acceptProgress({...step,trade:trade(step.id,"10")}),true);
    assert.equal(session.acceptProgress({...step,takeRecovery:"returning"}),true);
  }finally{session.close();}
});

test("a failure before progress belongs to the attempted revision and cannot displace a newer result",()=>{
  const before=trade("sale","9"),sale={...before,state:"releasing" as const,revision:"10"};
  const previous=retainTradeFeedback(undefined,{id:sale.id,stage:"Bitcoin locked",trade:before,pending:false});
  const failure=failedTradeProgress(sale,undefined,"Continue on the active device.");
  for(const prior of [undefined,previous]){
    const feedback=retainTradeFeedback(prior,failure);
    assert.equal(feedback.sale.revision,"10");
    assert.equal(feedback.sale.phase,"releasing");
    assert.equal(feedback.sale.error,failure.error);
    assert.equal(retainTradeFeedback(feedback,failedTradeProgress(before,undefined,"Late failure")),feedback);
  }
  const receipt=retainTradeFeedback(previous,{id:sale.id,stage:"Complete",pending:false,trade:{...sale,state:"completed",revision:"11"}});
  assert.equal(retainTradeFeedback(receipt,failure),receipt);
  const live=retainTradeFeedback(previous,{id:sale.id,stage:"Sending Bitcoin",pending:true,trade:sale});
  const advanced=failedTradeProgress(before,live.sale,"Unavailable");
  assert.equal(advanced.revision,sale.revision);
  assert.equal(advanced.phase,sale.state);
});

test("a follow-up failure follows its own verified advance and yields to a newer observation",async()=>{
  const queue:(()=>Promise<void>)[]=[],failed:string[]=[];
  const input=trade("sale","8"),advanced=trade("sale","9"),newer={...trade("sale","10"),state:"funded" as const};
  const step={id:input.id,stage:"Securing your trade…",trade:advanced,pending:true};
  const worker=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),
    sync:async()=>{throw new TradeFundsUnavailable("Unavailable");},
    failed:(trade,_error,_failures,progress)=>{
      const result=failedTradeProgress(trade,progress,"Unavailable","funds");
      assert.equal(result.pending,false);
      assert.equal(result.blocked,"funds");
      assert.equal(result.trade,undefined);
      failed.push(result.revision!);
    }});
  try{
    worker.observe(input);
    const first=queue.shift()!();
    assert.equal(worker.acceptProgress(step),true);
    await first;
    assert.deepEqual(failed,["9"]);
    worker.observe(advanced);
    const second=queue.shift()!();
    worker.observe(newer);
    await second;
    assert.deepEqual(failed,["9"]);
  }finally{worker.close();}
});

test("a wallet wake retains both trades and publishes only the current revision of each",async()=>{
  let busy=true;
  const queue:(()=>Promise<void>)[]=[],calls:string[]=[],published:Trade[]=[];
  let finish!:(result:Trade)=>void;
  const held=new Promise<Trade>(resolve=>{finish=resolve;});
  const first=trade("first","1"),second=trade("second","4"),newer=trade("first","2");
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>busy,enqueue:work=>{queue.push(work);},failed:(_trade,error)=>{throw error;},
    completed:result=>published.push(result),
    sync:async value=>{calls.push(value.id+":"+value.revision);return value===first?held:value;}});
  try{
    session.observe(first);session.observe(second);session.observe(first);
    assert.equal(queue.length,0);
    busy=false;session.wake();session.wake();
    assert.equal(queue.length,1);
    const work=queue.shift()!();
    session.observe(newer);session.observe(first);
    finish(first);await work;
    assert.deepEqual(published,[]);
    while(queue.length)await queue.shift()!();
    assert.deepEqual(calls,["first:1","first:2","second:4"]);
    assert.deepEqual(published,[newer,second]);
  }finally{session.close();}
});

test("an older receipt cannot settle the current check or cause a tight retry loop",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  const queue:(()=>Promise<void>)[]=[],published:Trade[]=[];
  const current=trade("sale","2"),receipts=[trade("sale","1"),trade("other","3"),current];
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),
    sync:async()=>receipts.shift()!,completed:value=>published.push(value),failed:(_,error)=>{throw error;}});
  try{
    session.observe(current);
    for(const delay of [500,1000]){
      await queue.shift()!();
      assert.deepEqual(published,[]);
      t.mock.timers.tick(delay-1);
      assert.equal(queue.length,0);
      t.mock.timers.tick(1);
    }
    await queue.shift()!();
    assert.deepEqual(published,[current]);
    assert.equal(queue.length,0);
  }finally{session.close();}
});

test("a late payout cannot clear live feedback before the latest check finishes",async()=>{
  const queue:(()=>Promise<void>)[]=[],updates:{revision:string;stage?:string;pending:boolean}[]=[];
  const initial=trade("sale","1"),latest={...initial,revision:"2",state:"funded" as const};
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),
    sync:async value=>value,
    completed:(result,stage)=>updates.push({revision:result.revision,stage,pending:false}),
    failed:(_,error)=>{throw error;}});
  function progress(value:Trade,stage:string,pending:boolean){
    if(session.acceptProgress({id:value.id,trade:value,stage,pending}))
      updates.push({revision:value.revision,stage,pending});
  }
  try{
    session.observe(initial);
    const first=queue.shift()!();
    progress(initial,"Securing funds",true);
    progress(initial,"Finished",false);
    session.observe(latest);
    progress(initial,"Late receipt",true);
    await first;
    assert.deepEqual(updates,[{revision:"1",stage:"Securing funds",pending:true}]);
    const second=queue.shift()!();
    progress(latest,"Funds secured",false);
    assert.equal(updates.length,1);
    await second;
    assert.deepEqual(updates.slice(1),[{revision:"2",stage:"Funds secured",pending:false}]);
    assert.equal(queue.length,0);
  }finally{session.close();}
});

test("a saved Take reports its return without a generic completion replacing it",async()=>{
  const queue:(()=>Promise<void>)[]=[],published:string[]=[];
  const value=trade("sale","1");
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),
    sync:async trade=>trade,failed:(_,error)=>{throw error;},completed:()=>published.push("checked")});
  try{
    session.observe(value);
    const check=queue.shift()!();
    for(const takeRecovery of ["returning","returned"] as const){
      const progress={id:value.id,stage:takeRecovery,takeRecovery,pending:takeRecovery==="returning"};
      if(session.acceptProgress(progress))published.push(takeRecovery);
    }
    await check;
    assert.deepEqual(published,["returning","returned"]);
  }finally{session.close();}
});

test("closing a session drops unfinished follow-up feedback on success or failure",async()=>{
  for(const fail of [false,true]){
    const queue:(()=>Promise<void>)[]=[],posts:string[]=[];
    const current=trade("sale","1");
    const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),
      sync:async value=>{if(fail)throw new Error("Late error");return value;},
      completed:()=>posts.push("completed"),failed:()=>posts.push("failed")});
    session.observe(current);
    const check=queue.shift()!();
    session.close();
    assert.equal(session.acceptProgress({id:current.id,stage:"Late stage",pending:true}),false);
    await check;
    assert.deepEqual(posts,[]);
    assert.equal(queue.length,0);
  }
});

for(const action of ["refund","release"] as const)test(`${action} receipt starts wallet follow-up without a mounted trade room`,async()=>{
  const queue:(()=>Promise<void>)[]=[], calls:string[]=[];
  const approved:Trade={...trade("sale","4"),state:action==="refund"?"refunding":"releasing",details:JSON.stringify({outcome:action})};
  const session=tradeFollowUp({role:()=>"seller",busy:()=>false,enqueue:work=>queue.push(work),failed:(_,error)=>{throw error;},
    sync:async value=>{calls.push(value.id);return {...value,revision:"5",state:action==="refund"?"refunded":"completed"};}});
  try{
    session.update(approved,action);session.observe(approved);
    await queue.shift()!();
    assert.deepEqual(calls,["sale"]);
    assert.equal(queue.length,0);
  }finally{session.close();}
});

test("neither a cancellation proposal nor an early return starts an agreed refund",()=>{
  const session=tradeFollowUp({role:()=>"seller",busy:()=>false,enqueue:()=>assert.fail("unexpected payout"),
    sync:async value=>value,failed:(_,error)=>{throw error;}});
  try{
    session.observe({...trade("sale","3"),state:"cancelling",details:"{}"});
    session.observe({...trade("sale","4"),state:"refunding",details:JSON.stringify({outcome:"early_refund"})});
  }finally{session.close();}
});

test("an unlocked wallet follows refreshed disputes once per uncovered set of locks",async()=>{
  const queue:(()=>Promise<void>)[]=[], revisions:string[]=[];
  const locks=[{txid:"a",vout:0,role:"maker_bond",value:10,script:"ab"}];
  const d={dispute:{},locks};
  const make=(revision:string,data:unknown):Trade=>({...trade("case",revision),state:"disputed",details:JSON.stringify(data)});
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),failed:(_,error)=>{throw error;},
    sync:async value=>{revisions.push(value.revision);return value;}});
  try{
    session.observe(make("1",d));
    const refreshed={...d,refreshProof:{}};
    session.observe(make("2",refreshed));session.observe(make("2",refreshed));
    await queue.shift()!();
    const covered={...refreshed,renewal:{command:{payload:JSON.stringify({locks})}}};
    session.observe(make("3",covered));
    session.observe(make("4",{...covered,locks:[{...locks[0],txid:"b"}]}));
    await queue.shift()!();
    session.observe(make("5",{...refreshed,executor:"buyer"}));
    assert.deepEqual(revisions,["2","4"]);assert.equal(queue.length,0);
  }finally{session.close();}
});

test("only the returning buyer prepares the missing payout after the seller has covered renewal",async()=>{
  const locks=[0,1].map(vout=>({txid:"renewed",vout,role:vout?"taker_bond":"maker_bond",value:5000,script:"ab"}));
  const d={locks,paymentReadyAt:1,readinessRenewal:{},readinessProof:{},renewal:{command:{payload:JSON.stringify({locks})}}};
  const current:Trade={...trade("sale","7"),state:"funded",details:JSON.stringify(d)};
  for(const buyer of [true,false]){
    const queue:(()=>Promise<void>)[]=[],calls:string[]=[];
    const session=tradeFollowUp({busy:()=>false,role:()=>buyer?"buyer":"seller",enqueue:work=>queue.push(work),failed:(_,error)=>{throw error;},
      sync:async value=>{
        calls.push(value.revision);
        return {...current,revision:"8",details:JSON.stringify({...d,payout:{}})};
      }});
    try{
      session.observe(current);session.observe(current);
      if(buyer)await queue.shift()!();
      assert.deepEqual(calls,buyer?["7"]:[]);
      session.observe({...current,revision:"9",state:"payment_sent",details:JSON.stringify({...d,paymentReport:{}})});
      session.observe({...current,revision:"10",state:"cancelling"});
      assert.equal(queue.length,0);
    }finally{session.close();}
  }
});

test("two missed renewal events rearm both locks without visiting the trade, then stop after settlement",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  const queue:(()=>Promise<void>)[]=[],reads:string[]=[],approvals:string[]=[];
  const day=86400;
  const position=(revision:number,cycle:number,covered:boolean):Trade=>{
    const locks=[0,1].map(vout=>({txid:String(cycle),vout,role:vout?"taker_bond":"maker_bond",value:vout?5000:105000,script:"ab"}));
    return {...trade("sale",String(revision)),state:"payment_sent",details:JSON.stringify({
      generation:"current",locks,paymentReadyAt:1,readinessRenewal:{},escrowExpiresAt:(cycle*30+32)*day,
      readinessProof:cycle?{}:undefined,renewal:covered?{command:{payload:JSON.stringify({locks})}}:undefined,
    })};
  };
  let cycle=0;
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),failed:(_trade,e)=>{throw e;},
    checkRenewal:async(id,generation)=>{
      reads.push(id+":"+generation);
      return position(++cycle*2,cycle,false);
    },
    sync:async value=>{
      approvals.push(value.revision);
      return position(Number(value.revision)+1,cycle,true);
    }});
  try{
    session.observe(position(1,0,true));
    for(const n of [1,2]){
      t.mock.timers.tick(n*30*day*1000-Date.now());
      assert.equal(queue.length,0,"long timers must not overflow");
      t.mock.timers.tick(120000);
      assert.equal(queue.length,1);
      await queue.shift()!();
      await queue.shift()!();
      assert.equal(queue.length,0);
      assert.equal(approvals.length,n);
      // A delayed command reply or market hint must leave the new deadline alone.
      session.update(trade("sale","1"));
      session.observe(trade("sale","1"));
      assert.equal(queue.length,0,"stale match scheduled after renewal");
    }
    session.observe({...position(6,2,true),state:"completed"});
    t.mock.timers.tick(60*day*1000);
    assert.equal(queue.length,0);
    assert.deepEqual(reads,["sale:current","sale:current"]);
    assert.deepEqual(approvals,["2","4"]);
  }finally{session.close();}
});

test("a late deadline read cannot reopen a selected payout or cross a session lock",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  for(const locked of [false,true]){
    const queue:(()=>Promise<void>)[]=[],calls:string[]=[];
    const d={generation:"case",dispute:{},escrowExpiresAt:1,locks:[{},{}]};
    const initial:Trade={...trade("case","3"),state:"disputed",details:JSON.stringify(d)};
    const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),failed:(_trade,error)=>{throw error;},
      sync:async value=>{calls.push(value.id);return value;},
      checkRenewal:async()=>{
        if(locked)session.close();
        else session.observe({...initial,revision:"5",state:"adjudicating"});
        return {...initial,revision:"4",details:JSON.stringify({...d,refreshProof:{}})};
      }});
    session.observe(initial);
    t.mock.timers.tick(120000);await queue.shift()!();
    t.mock.timers.tick(3600000);
    assert.equal(queue.length,0);
    assert.deepEqual(calls,[]);
    session.close();
  }
});

test("an advanced matched receipt continues once without another market hint",async()=>{
  const queue:(()=>Promise<void>)[]=[],revisions:string[]=[];
  const paired=trade("first","2");
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),failed:(_trade,error)=>{throw error;},
    sync:async value=>{revisions.push(value.revision);return paired;}});
  try{
    session.observe(trade("first","1"));
    await queue.shift()!();
    await queue.shift()!();
    assert.deepEqual(revisions,["1","2"]);
    assert.equal(queue.length,0);
  }finally{session.close();}
});

test("a failed trade keeps its backoff while a healthy trade progresses and close cancels retries",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  const queue:(()=>Promise<void>)[]=[],calls:string[]=[],failed:string[]=[];
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>{queue.push(work);},
    failed:trade=>{failed.push(trade.id);},
    sync:async value=>{calls.push(value.id);if(value.id==="first")throw Error("Lost reply");return value;}});
  try{
    session.observe(trade("first","1"));session.observe(trade("second","1"));
    while(queue.length)await queue.shift()!();
    assert.deepEqual(calls,["first","second"]);assert.deepEqual(failed,["first"]);
    session.observe(trade("first","2"));session.wake();
    t.mock.timers.tick(499);assert.equal(queue.length,0);
    t.mock.timers.tick(1);assert.equal(queue.length,1);
    session.close();await queue.shift()!();
    assert.deepEqual(calls,["first","second"]);
  }finally{session.close();}
});

const pairedDetails=JSON.stringify({makerBondPaired:true,locks:[{role:"maker_bond"},{role:"taker_bond"}]});

test("the taker lets the maker finish pairing but takes over promptly on silence or at cutoff",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const queue:(()=>Promise<void>)[]=[],checks:string[]=[];
  const pairing=(id:string,deadline:number):Trade=>({...trade(id,"2"),maker_role:"seller",
    details:JSON.stringify({outcome:"pairing",pairingConsent:{},fundingDeadline:deadline})});
  const session=tradeFollowUp({busy:()=>false,role:()=>"buyer",enqueue:work=>queue.push(work),
    failed:(_,error)=>{throw error;},sync:async value=>{checks.push(value.id+":"+value.revision);return value;}});
  try{
    session.observe(pairing("confirmed",60));
    session.observe(pairing("cutoff",2));
    session.observe(pairing("silent",60));
    session.observe({...pairing("maker",60),maker_role:"buyer"});
    await queue.shift()!();
    t.mock.timers.tick(500);
    session.observe({...trade("confirmed","3"),maker_role:"seller",details:pairedDetails});
    await queue.shift()!();
    t.mock.timers.tick(499);assert.equal(queue.length,0);
    t.mock.timers.tick(1);await queue.shift()!();
    t.mock.timers.tick(999);assert.equal(queue.length,0);
    t.mock.timers.tick(1);await queue.shift()!();
    assert.deepEqual(checks,["maker:2","confirmed:3","cutoff:2","silent:2"]);
  }finally{session.close();}
});

test("a confirmed pairing immediately wakes buyer approval during a long observation backoff",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  const queue:(()=>Promise<void>)[]=[],checks:string[]=[];
  const pairing:Trade={...trade("pair","5"),maker_role:"seller",details:JSON.stringify({outcome:"pairing",pairingConsent:{},fundingDeadline:600})};
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),failed:()=>{},
    sync:async value=>{
      checks.push(value.revision);
      if(value.revision!=="8")throw new PairingObservationPending(value);
      return value;
    }});
  try{
    session.observe(pairing);
    for(const delay of [2000,500,1000,2000,4000,8000,16000,32000]){
      t.mock.timers.tick(delay);await queue.shift()!();
    }
    session.observe({...pairing,revision:"6"});
    assert.equal(queue.length,0,"a newer revision alone cannot bypass backoff");
    session.observe({...pairing,revision:"7",details:JSON.stringify({makerBondPaired:true,locks:[{role:"maker_bond"}]})});
    assert.equal(queue.length,0,"the paired flag alone cannot bypass backoff");
    session.observe({...pairing,revision:"8",details:pairedDetails});
    assert.equal(queue.length,1);
    await queue.shift()!();
    assert.equal(checks.at(-1),"8");
    t.mock.timers.tick(60000);
    assert.equal(queue.length,0);
  }finally{session.close();}
});

test("a pending pairing wakes at the funding deadline once, then backs off again",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  const queue:(()=>Promise<void>)[]=[],checks:number[]=[];
  const pairing={...trade("pair","5"),details:JSON.stringify({outcome:"pairing",fundingDeadline:35})};
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),failed:()=>{},
    sync:async value=>{checks.push(Date.now());throw new PairingObservationPending(value);}});
  try{
    session.observe(pairing);
    for(const time of [0,500,1500,3500,7500,15500,31500]){
      t.mock.timers.tick(time-Date.now());await queue.shift()!();
    }
    t.mock.timers.tick(3499);assert.equal(queue.length,0);
    t.mock.timers.tick(1);await queue.shift()!();
    assert.equal(checks.at(-1),35000);
    t.mock.timers.tick(59999);assert.equal(queue.length,0);
    t.mock.timers.tick(1);assert.equal(queue.length,1);
  }finally{session.close();}
});

test("a newer trade can progress immediately after a stale check fails",async()=>{
  const queue:(()=>Promise<void>)[]=[],checked:Trade[]=[],published:Trade[]=[];
  const matched=trade("first","1"),funded={...matched,state:"funded" as const,revision:"2"};
  let reject!:(error:Error)=>void;
  const held=new Promise<Trade>((_,fail)=>{reject=fail;});
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),failed:(_trade,error)=>{throw error;},
    completed:value=>published.push(value),
    sync:async value=>{checked.push(value);return value===matched?held:value;}});
  try{
    session.observe(matched);
    const work=queue.shift()!();
    session.update(funded);
    reject(new Error("Previous revision failed"));await work;
    assert.deepEqual(published,[]);
    await queue.shift()!();
    assert.deepEqual(checked,[matched,funded]);
    assert.deepEqual(published,[funded]);
    assert.equal(queue.length,0);
  }finally{session.close();}
});

test("a busy outcome retains the current trade until the wallet wakes it",async()=>{
  let busy=false,attempts=0;
  const queue:(()=>Promise<void>)[]=[],completed:string[]=[];
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>busy,enqueue:work=>{queue.push(work);},failed:(_trade,error)=>{throw error;},
    sync:async value=>{
      if(attempts++===0){busy=true;throw new FinancialBusy("Wallet became busy");}
      completed.push(value.id);return value;
    }});
  try{
    session.observe(trade("first","1"));await queue.shift()!();
    session.observe(trade("second","2"));
    assert.equal(queue.length,0);
    busy=false;session.wake();
    while(queue.length)await queue.shift()!();
    assert.deepEqual(completed,["first","second"]);
  }finally{session.close();}
});

test("an ineligible funding balance waits for a changed trade instead of retrying on a timer",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  const queue:(()=>Promise<void>)[]=[],attempts:string[]=[],errors:unknown[]=[];
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>{queue.push(work);},
    failed:(_trade,error)=>errors.push(error),
    sync:async value=>{
      attempts.push(value.revision);
      if(value.revision==="1")throw new TradeFundsUnavailable("Check renewal.");
      return value;
    }});
  try{
    const first=trade("seller","1");
    session.observe(first);await queue.shift()!();
    session.observe(first);session.wake();t.mock.timers.tick(120000);
    assert.equal(queue.length,0);
    assert.equal(errors.length,1);
    session.observe(trade("seller","2"));await queue.shift()!();
    assert.deepEqual(attempts,["1","2"]);
  }finally{session.close();}
});

test("a deferred match or seller release stays with the worker and other sync wakes the room once",async()=>{
  for(const [state,role,owner] of [
    ["matched","seller","worker"],["matched","buyer","worker"],
    ["releasing","seller","worker"],["releasing","buyer","room"],
    ["payment_sent","seller","room"],
  ] as const){
    let busy=true;
    const queue:(()=>Promise<void>)[]=[],calls:string[]=[];
    const session=tradeFollowUp({role:()=>role,busy:()=>busy,enqueue:work=>queue.push(work),failed:(_,err)=>{throw err;},
      sync:async value=>{calls.push("worker:"+value.id);return value;},syncReady:id=>calls.push("room:"+id)});
    try{
      const current={...trade("sale","3"),state};
      assert.throws(()=>session.defer(current),FinancialBusy);
      session.wake();
      assert.equal(queue.length,0);assert.deepEqual(calls,[]);
      busy=false;
      session.wake();session.wake();
      while(queue.length)await queue.shift()!();
      assert.deepEqual(calls,[owner+":sale"],state+" "+role);
    }finally{session.close();}
  }
});

test("failed claims retain exact work while unrelated recovery publishes",async()=>{
  let waiting=false;
  const calls:string[]=[];
  const terminal=(id:string,revision="1")=>({id,revision,state:"completed",details:'{"generation":"one","preparation":{}}'} as Trade);
  const owner=tradeRetention({capture:()=>()=>true,actor:()=>"buyer",retry:()=>{waiting=true;},
    wake:()=>{},retainContext:async trade=>{calls.push(`context:${trade.id}:${trade.revision}`);},
    recover:async trade=>{calls.push(`recover:${trade.id}:${trade.revision}`);},
    claim:async trade=>{calls.push(`claim:${trade.id}:${trade.revision}`);if(trade.id==="a"&&calls.filter(call=>call.startsWith("claim:a:")).length===1)throw new Error("held");},
  });
  owner.observe(terminal("a"));await setImmediate();
  assert.equal(waiting,true);
  owner.observe(terminal("b"));owner.observe(terminal("a","2"));owner.flush(waiting);await setImmediate();
  assert.equal(calls.filter(call=>call.startsWith("claim:a:")).length,1);
  assert.ok(calls.includes("recover:b:1"));
  assert.ok(calls.includes("recover:a:2"));
  waiting=false;owner.flush(waiting);await setImmediate();
  assert.deepEqual(calls.filter(call=>call.startsWith("claim:a:")),["claim:a:1","claim:a:1"]);
  assert.equal(calls.filter(call=>call==="recover:a:2").length,1);
  assert.equal(owner.flush(false),true);
  owner.close();
});

test("an executor prompt cannot authorize a renewal and stops at payout preparation",()=>{
  const t:Trade={...trade("case","4"),state:"adjudicating",maker:"alice",maker_role:"buyer",taker:"bob"};
  const d={maker:{actor:"alice"},taker:{actor:"bob"},executor:"buyer",released:{},dispute:{}} as TradeDetails;
  const policy=escrowRenewalPolicy(t,d,"alice");
  assert.equal(policy.prompt,true);
  assert.equal(policy.eligible,false);
  assert.equal(policy.automatic,false);
  assert.equal(escrowRenewalPolicy(t,d,"bob").prompt,false);
  for(const field of ["bitcoin","preparation"])
    assert.equal(escrowRenewalPolicy(t,{...d,[field]:{}},"alice").prompt,false);
});

test("a quiet escrow can outlive its queue permission without changing revision",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  const queue:(()=>Promise<void>)[]=[],approved:string[]=[];
  const locks=[0,1].map(vout=>({role:vout?"taker_bond":"maker_bond",txid:"ab",vout,script:"cd",value:5000}));
  const position=(revision:string,expiresAt:number):Trade=>({...trade("sale",revision),state:"payment_sent",
    details:JSON.stringify({generation:"current",paymentReadyAt:1,escrowExpiresAt:1,locks,
      readinessRenewal:{command:{payload:JSON.stringify({locks,refresh:{queue:{expiresAt}}})}}})});
  const initial=position("1",650);
  const session=tradeFollowUp({role:()=>"buyer",busy:()=>false,enqueue:work=>queue.push(work),failed:(_,err)=>{throw err;},
    checkRenewal:async()=>initial,
    sync:async value=>{approved.push(value.revision);return position("2",60*86400);}});
  try{
    session.observe(initial);
    for(const delay of [120000,120000,240000]){
      t.mock.timers.tick(delay);
      assert.equal(queue.length,1);
      await queue.shift()!();
    }
    assert.equal(queue.length,1);
    await queue.shift()!();
    assert.deepEqual(approved,["1"]);
    t.mock.timers.tick(120000);
    await queue.shift()!();
    assert.equal(queue.length,0);
  }finally{session.close();}
});
