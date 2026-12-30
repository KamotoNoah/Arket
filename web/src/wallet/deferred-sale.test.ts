import assert from "node:assert/strict";
import {test} from "node:test";
import {setImmediate} from "node:timers/promises";
import {deferredSales} from "./deferred-sale";
import type {FinancialOperation} from "./financial";

function deposit(id:string,deferSale=true,seconds=600){
  const snapshot={maker_role:"seller",details:JSON.stringify({latestMatchAt:Math.floor(Date.now()/1000)+seconds})};
  const funding={snapshot,deferSale,offlinePairing:{limitSats:"110000"}};
  return {id,status:"observed",stages:new Map([["submit",{stage:"submit",funding}]])} as unknown as FinancialOperation;
}
const enqueue=async(work:()=>Promise<void>)=>{await work();return true;};

test("only a live deferred deposit can use a balance already observed at unlock",async()=>{
  const calls:string[]=[];
  const sales=deferredSales(enqueue,async id=>{calls.push(id);return "done";});
  sales.wake("110330");
  sales.observe(deposit("ordinary",false));
  sales.observe(deposit("expired",true,-60));
  sales.observe({...deposit("incomplete"),status:"uncertain"});
  sales.observe(deposit("approved"));
  await setImmediate();
  sales.observe(deposit("approved"));
  sales.coinsChanged();
  sales.wake("220660");
  await setImmediate();
  assert.deepEqual(calls,["approved"]);
  sales.close();
});

test("a shortfall does no work and a renewed input can qualify at the same balance",async()=>{
  let checks=0;
  const sales=deferredSales(enqueue,async()=>++checks===1?"wait":"done");
  sales.observe(deposit("bond"));
  sales.wake("110329");
  await setImmediate();
  assert.equal(checks,0);
  sales.wake("110330");
  await setImmediate();
  sales.wake("110330");
  await setImmediate();
  assert.equal(checks,1);
  sales.coinsChanged();
  sales.wake("110330");
  await setImmediate();
  assert.equal(checks,2);
  sales.close();
});

test("a busy offer does not block another and closing cancels queued work",async()=>{
  const calls:string[]=[];
  const sales=deferredSales(enqueue,async id=>{
    calls.push(id);
    if(id==="busy")throw new Error("Another writer");
    return "done";
  });
  try{
    sales.observe(deposit("busy"));
    sales.observe(deposit("ready"));
    sales.wake("110330");
    await setImmediate();
    assert.deepEqual(calls,["busy","ready"]);
  }finally{sales.close();}
  let queued!:()=>Promise<void>;
  const stopped=deferredSales(async work=>{queued=work;return true;},async()=>assert.fail("closed wallet"));
  stopped.observe(deposit("closed"));
  stopped.wake("110330");
  stopped.close();
  await queued();
});

test("a sibling fill wakes only live seller deposits and survives a check already in flight",async()=>{
  const calls:string[]=[];
  const winner=deposit("winner",false),other=deposit("other",false),deferred=deposit("later");
  const sales=deferredSales(enqueue,async id=>{
    calls.push(id);
    if(calls.length===1)sales.afterSale([winner,other,deferred,deposit("expired",false,-1)],winner.id);
    return "done";
  });
  try{
    sales.observe(winner);
    sales.observe(other);
    sales.observe(deferred);
    sales.wake("110330");
    await setImmediate();
    assert.deepEqual(calls,["later","later","other"]);
    sales.wake("220660");
    await setImmediate();
    assert.equal(calls.length,3);
  }finally{sales.close();}
});

for(const order of ["deposit first","fill first","restored after fill"]){
  test(`a shared sale rechecks its sibling once (${order})`,async()=>{
    const calls:string[]=[],winner=deposit("winner",false),other=deposit("other",false);
    const sales=deferredSales(enqueue,async id=>{calls.push(id);return "done";});
    try{
      sales.wake("0");
      if(order==="deposit first")sales.observe(other);
      const uncertain={...other,status:"uncertain" as const};
      sales.afterSale(order==="restored after fill"?[winner]:[winner,order==="fill first"?uncertain:other],winner.id);
      if(order==="restored after fill")sales.restored(uncertain);
      sales.wake("110330");
      if(order!=="deposit first"){
        sales.observe(uncertain);
        await setImmediate();
        assert.deepEqual(calls,[]);
      }
      sales.observe(other);
      sales.observe(other);
      await setImmediate();
      assert.deepEqual(calls,["other"]);
      sales.afterSale([winner,other],winner.id);
      if(order==="restored after fill")sales.restored(other);
      sales.observe(other);
      sales.observe(deposit("new",false));
      sales.coinsChanged();
      sales.wake("220660");
      await setImmediate();
      assert.deepEqual(calls,["other"]);
    }finally{sales.close();}
  });
}

test("an imported deposit waits for admission and only a verified fill can re-arm it",async()=>{
  const calls:string[]=[],other=deposit("other",false);
  const sales=deferredSales(enqueue,async id=>{calls.push(id);return "done";});
  try{
    sales.wake("110330");
    sales.restored(other);
    sales.observe(other);
    sales.coinsChanged();
    sales.wake("220660");
    await setImmediate();
    assert.deepEqual(calls,[]);
    sales.afterSale([],"winner");
    sales.restored(other);
    await setImmediate();
    assert.deepEqual(calls,[]);
    sales.observe(other);
    await setImmediate();
    assert.deepEqual(calls,["other"]);
  }finally{sales.close();}
});

test("a second verified fill revisits a replacement but never a winning deposit",async()=>{
  const calls:string[]=[],first=deposit("first"),second=deposit("second",false),other=deposit("other",false);
  const sales=deferredSales(enqueue,async id=>{calls.push(id);return "done";});
  try{
    sales.observe(first);
    sales.afterSale([first,second,other],first.id);
    sales.wake("110330");
    await setImmediate();
    assert.deepEqual(calls,["second","other"]);
    sales.afterSale([first,second,other],second.id);
    sales.observe(first);
    await setImmediate();
    assert.deepEqual(calls,["second","other","other"]);
  }finally{sales.close();}
});
