import assert from "node:assert/strict";
import {test} from "node:test";
import type {Trade} from "../protocol";
import {currentFunding,fundingNeed,fundingStep,receiveProgress,type FundingRequest} from "./funding-request";

const source={id:"offer",revision:"1",details:'{"generation":"one"}'} as Trade;
const request:FundingRequest={
  source,session:"wallet",actor:"buyer",amount:3000n,required:5000n,
  action:"match",choice:{fiat:"10000",method:"ach"},phase:"receiving",
};
const wallet={availableSats:"5000",connected:true,preparing:false,conversionPending:false};

test("only spendable sats cover a shortfall, including the seller's reserve exactly once",()=>{
  assert.deepEqual(fundingNeed("publish",5000n,"10000",124633n),{required:129633n,shortfall:119633n,covered:false});
  assert.deepEqual(fundingNeed("lock",129633n,"5000",124633n),{required:5000n,shortfall:0n,covered:true});
  assert.equal(fundingNeed("lock",10000n,"0",11000n).required,0n);
  assert.equal(fundingNeed("match",5000n,"7500").shortfall,0n);
  assert.deepEqual(fundingNeed("match",5000n),{required:5000n,shortfall:0n,covered:false});
});

test("Receive reduces the suggested amount on partial credit and waits for spendable funds",()=>{
  assert.deepEqual(receiveProgress(request,{...wallet,availableSats:"3500"}),{remaining:1500n,suggested:"1500",funded:false});
  assert.deepEqual(receiveProgress(request,{...wallet,availableSats:"1000"}),{remaining:4000n,suggested:"3000",funded:false});
  for(const change of [{availableSats:undefined},{connected:false},{preparing:true},{conversionPending:true}])
    assert.equal(receiveProgress(request,{...wallet,...change}).funded,false);
  assert.equal(receiveProgress(request,wallet).funded,true);
});

test("only display updates can carry a selection into a new snapshot",()=>{
  const current=(trade:Trade|undefined)=>currentFunding(request,trade,"buyer","wallet");
  assert.equal(current({...source,event_seq:"9"}),request);
  assert.equal(current(undefined),undefined);
  for(const change of [{id:"other"},{revision:"3"},{details:'{"generation":"two"}'}])
    assert.equal(current({...source,...change}),undefined);
  assert.equal(currentFunding(request,source,"seller","wallet"),undefined);
  assert.equal(currentFunding(request,source,"buyer","new-session"),undefined);
});

test("an automatic funding check cannot close the seller's top-up or approve a manual lock",()=>{
  const sale={...request,action:"lock" as const,choice:undefined};
  const checking={checkingSale:true,ready:false,method:"ach",waitingForRate:false,covered:false};
  assert.equal(fundingStep(sale,checking),"wait");
  assert.equal(fundingStep(sale,{...checking,checkingSale:false}),"dismiss");
  assert.equal(fundingStep(request,checking),"dismiss");
  const funded={...sale,phase:"funded" as const};
  assert.equal(fundingStep(funded,{...checking,covered:true}),"wait");
  assert.equal(fundingStep(funded,{...checking,checkingSale:false,action:"lock",ready:true,covered:true}),"review");
});

test("a Take needs a fresh quote for the original choice and sufficient funds at review",()=>{
  const room={action:"match" as const,fiat:"10000",method:"ach",ready:true,waitingForRate:false,covered:true};
  assert.equal(fundingStep(request,room),"wait");
  assert.equal(fundingStep({...request,phase:"funded"},room),"reprice");
  const waiting={...request,phase:"repricing" as const};
  assert.equal(fundingStep(waiting,{...room,waitingForRate:true,covered:false}),"wait");
  for(const change of [{fiat:"10500"},{method:"wise"},{ready:false},{action:undefined},{covered:false}])
    assert.equal(fundingStep(waiting,{...room,...change}),"dismiss");
  assert.equal(fundingStep(waiting,room),"review");
  for(const action of ["publish","lock"] as const)
    assert.equal(fundingStep({...request,action,phase:"funded",choice:undefined},{...room,action}),"review");
});
