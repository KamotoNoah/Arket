import {test} from "node:test";
import assert from "node:assert/strict";
import {RequestError,savedTradeFailure} from "./client";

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
