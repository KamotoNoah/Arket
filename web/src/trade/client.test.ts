import {test} from "node:test";
import assert from "node:assert/strict";
import {marketRates,RequestError,savedTradeFailure} from "./client";

test("opening a listing shares the market read while cancellation, expiry and retries stay independent",async t=>{
 const now=Date.now();
 t.mock.timers.enable({apis:["Date"],now});
 let count=0,age=0,fail=false;
 const rate=marketRates(async currency=>{
   count++;
   if(fail)throw new Error("unavailable");
   return {currency,signature:"",source:"market",rate:String(count),as_of:new Date(Date.now()-age).toISOString()};
 });
 const market=new AbortController(),room=new AbortController().signal;
 const list=rate("EUR",market.signal),listing=rate("EUR",room);
 market.abort();
 await assert.rejects(list,{name:"AbortError"});
 assert.equal((await listing).rate,"1");
 assert.equal((await rate("EUR",room)).rate,"1");
 assert.equal((await rate("USD",room)).rate,"2");
 assert.equal((await rate("EUR",room,true)).rate,"3","explicit refresh after funding");
 t.mock.timers.tick(30_000);
 age=14*60_000-1000;
 assert.equal((await rate("EUR",room)).rate,"4");
 t.mock.timers.tick(1000);
 fail=true;
 await assert.rejects(rate("EUR",room),/unavailable/);
 fail=false;
 assert.equal((await rate("EUR",room)).rate,"6");
});

test("saved-trade causes distinguish unavailable, missing and unauthorized records without exposing error bodies",()=>{
  const secret="private provider body";
  for(const [status,expected] of [[503,/unavailable/],[429,/unavailable/],[404,/original platform/],[401,/renew access/],[403,/renew access/]] as const){
    const message=savedTradeFailure(new RequestError(status,secret));
    assert.match(message,expected);assert.ok(!message.includes(secret));
  }
  for(const error of [new TypeError(secret),new DOMException(secret,"TimeoutError")])
    assert.match(savedTradeFailure(error),/Check your connection/);
  assert.match(savedTradeFailure(new Error(secret)),/Keep its records/);
  assert.ok(!savedTradeFailure(new Error(secret)).includes(secret));
});

test("authenticated service failures preserve status without rendering payload details",async()=>{
 const {request}=await import("./client"),{wallet}=await import("../wallet/client");
 const original=wallet.service;
 try{
  for(const [status,expected]of [[503,/unavailable/],[401,/renew access/],[404,/original platform/]]as const){
   wallet.service=async()=>({protocol:"arket.service.v1",network:"mutinynet",service:"",id:"",operation:"snapshot",digest:"",status,payload:JSON.stringify({message:"The platform request failed."})});
   await assert.rejects(request("snapshot",{listed:false}),error=>{assert.ok(error instanceof RequestError);assert.equal(error.status,status);assert.match(savedTradeFailure(error),expected);return true;});
  }
  wallet.service=async()=>({protocol:"arket.service.v1",network:"mutinynet",service:"",id:"",operation:"snapshot",digest:"",status:200,payload:'{"ok":true}'});
  assert.deepEqual(await request("snapshot",{listed:false}),{ok:true});
 }finally{wallet.service=original;}
});
