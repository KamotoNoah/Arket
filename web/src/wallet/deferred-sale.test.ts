import assert from "node:assert/strict";
import {test} from "node:test";
import {setImmediate} from "node:timers/promises";
import {deferredSales} from "./deferred-sale";
import type {FinancialOperation} from "./financial";

function deposit(id:string,deferSale=true,seconds=600){
  const snapshot={details:JSON.stringify({latestMatchAt:Math.floor(Date.now()/1000)+seconds})};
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
