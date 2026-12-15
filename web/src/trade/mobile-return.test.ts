import {test} from "node:test";
import assert from "node:assert/strict";
import type {Trade} from "../protocol";
import {forgetPlace,returnTrade,samePlace,savePlace,savedPlace} from "./mobile-return";

test("returning from a bank app restores only this account’s own trade, and scroll only at the same revision",t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"localStorage");
  let storage="";
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{
    getItem:()=>storage||null,setItem:(_:string,value:string)=>{storage=value;},removeItem:()=>{storage="";},
  }});
  t.after(()=>{if(previous)Object.defineProperty(globalThis,"localStorage",previous);else Reflect.deleteProperty(globalThis,"localStorage");});
  const trade={id:"private-trade-id",revision:"42",details:"confidential",fiat_minor:"2000"} as Trade;
  const later={...trade,revision:"43"};
  savePlace("my-account",trade,120,87,1000);
  assert.doesNotMatch(storage,/my-account|private-trade-id|confidential|fiat|2000/);
  const place=savedPlace(1001)!;
  assert.equal(place.y,120);
  assert.equal(place.chat,87);
  assert.equal(returnTrade("other-account",[trade],place),undefined);
  assert.equal(returnTrade("my-account",[later],place),later);
  assert.equal(samePlace("my-account",trade,place),true);
  assert.equal(samePlace("my-account",later,place),false);
  assert.equal(savedPlace(1000+30*60_000),undefined);
  assert.equal(storage,"");
  savePlace("my-account",trade,-1,undefined,1000);
  assert.equal(savedPlace(1001),undefined);
  savePlace("my-account",trade,0,undefined,1000);
  forgetPlace();
  assert.equal(savedPlace(1001),undefined);
});
