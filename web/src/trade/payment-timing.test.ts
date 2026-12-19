import assert from "node:assert/strict";
import test from "node:test";
import {validFundingWindow} from "./terms";
import {validatePreset} from "./presets";
import {offerPaymentSchedule,chatDeadline,coverageWindow, ESCROW_RESERVE, makerFundingPolicy, selectedPayment, validPaymentDuration} from "./payment-timing";

const seconds = (iso:string) => Date.parse(iso) / 1000;

test("reopening a preset keeps allowed choices and applies the current payment and chat rules",()=>{
  const saved=validatePreset({id:"saved",name:"Saved",role:"buyer",currency:"EUR",publicDuration:86400,
    range:false,minimum:"10",maximum:"",premiumBps:0,fundingWindow:10800,
    paymentOptions:[{method:"wise",seconds:21600},{method:"swift",seconds:86400}]});
  const methods=saved.paymentOptions.map(o=>o.method),preferences=Object.fromEntries(saved.paymentOptions.map(o=>[o.method,o.seconds]));
  const current=[
    {method:"wise",class:"regular" as const,min:14400,default:86400,ceil:172800,chatSeconds:43200},
    {method:"swift",class:"slow" as const,min:86400,default:86400,ceil:604800},
  ];
  const profile={currency:"EUR",route:"EUR wire",hours:72};
  assert.deepEqual(offerPaymentSchedule(methods,preferences,current,profile).paymentOptions,[
    {method:"wise",class:"regular",seconds:21600,chatSeconds:43200},
    {method:"swift",class:"slow",seconds:72*3600,chatSeconds:undefined},
  ]);
  const changed=offerPaymentSchedule(methods,preferences,[{...current[0],min:86400},current[1]]);
  assert.deepEqual(changed.paymentOptions,[{method:"wise",class:"regular",seconds:86400,chatSeconds:43200}]);
});

test("grouped timers keep the review order and the longest applicable preference",()=>{
  const rules=["a","b","c"].map(method=>({method,class:"instant" as const,min:14400,default:43200,ceil:86400,chatSeconds:method==="b"?14400:undefined}));
  const {groups,paymentOptions}=offerPaymentSchedule(["a","b","c"],{a:21600,b:32400,c:28800},rules);
  assert.deepEqual([...groups.values()].map(g=>g.methods),[["a","c"],["b"]]);
  assert.deepEqual(paymentOptions.map(o=>[o.method,o.seconds]),[["a",28800],["b",32400],["c",28800]]);
});

test("custom names share a policy, preserving their order and exact selection",()=>{
  const regular={choices:[10800],default:10800},instant={choices:[9000],default:9000};
  const rules=[
    {method:"custom",class:"regular" as const,min:86400,default:86400,ceil:172800},
    {method:"wise",class:"instant" as const,min:14400,default:21600,ceil:86400},
  ];
  const policy={paymentWindows:rules,fundingWindows:{regular,instant,slow:regular}};
  const first="custom:Local Pay",second="custom:送金";
  const methods=[first,"wise",second];
  const {groups,paymentOptions}=offerPaymentSchedule(methods,{[second]:108000},rules);
  assert.deepEqual([...groups.values()].map(group=>group.methods),[[first,second],["wise"]]);
  assert.deepEqual(paymentOptions.map(o=>[o.method,o.seconds]),[[first,108000],["wise",21600],[second,108000]]);
  assert.equal(selectedPayment({paymentOptions,paymentMethod:second}),paymentOptions[2]);
  assert.equal(makerFundingPolicy([first,second],policy),regular);
  assert.equal(makerFundingPolicy(methods,policy),instant);
  for(const invalid of ["custom","custom:","custom:bad|name"]){
    assert.equal(makerFundingPolicy([invalid],policy),undefined);
    assert.deepEqual(offerPaymentSchedule([invalid],{},rules).paymentOptions,[]);
  }
  assert.deepEqual(offerPaymentSchedule([first],{},rules.slice(1)).paymentOptions,[]);
});

test("SEPA spans exactly 48 elapsed hours across a weekend",()=>{
  const start=seconds("2026-03-06T17:00:00Z");
  const duration=seconds("2026-03-08T17:00:00Z")-start;
  assert.equal(duration,48*3600);
  assert.ok(validPaymentDuration({method:"sepa",seconds:duration}));
  assert.ok(!validPaymentDuration({method:"sepa",seconds:duration-3600}));
});

test("only an offered method with an explicit whole-hour duration can be selected",()=>{
  const wise={method:"wise",class:"instant" as const,seconds:4*3600};
  assert.equal(selectedPayment({paymentMethod:"wise",paymentOptions:[wise]}),wise);
  assert.throws(()=>selectedPayment({paymentMethod:"swift",paymentOptions:[wise]}),/missing/);
  assert.ok(validPaymentDuration(wise));
  for(const seconds of [3600,14401,169*3600])assert.ok(!validPaymentDuration({method:"wise",seconds}));
  assert.ok(!validPaymentDuration({method:"swift",seconds:23*3600}));
  assert.ok(validPaymentDuration({method:"swift",seconds:24*3600}));
});

test("mixed offers reserve for the longest applicable rule", () => {
  const instant = 4 * 3600, twoDays = 2 * 86400, sevenDays = 7 * 86400;
  const fast={method:"sepa-instant",class:"instant" as const,seconds:instant};
  const regular={method:"sepa",class:"regular" as const,seconds:twoDays};
  const wire={method:"swift",class:"slow" as const,seconds:sevenDays};
  assert.equal(coverageWindow([fast],ESCROW_RESERVE),instant+ESCROW_RESERVE);
  assert.equal(coverageWindow([fast],120*3600),instant+120*3600);
  assert.equal(coverageWindow([fast,regular],ESCROW_RESERVE),twoDays+ESCROW_RESERVE);
  assert.equal(coverageWindow([regular,wire],ESCROW_RESERVE),sevenDays+ESCROW_RESERVE);
});

test("a mixed offer uses the coordinator's instant funding choices and default", () => {
  const instant={choices:[7200,9000,10800],default:7200};
  const regular={choices:[10800,14400],default:14400};
  const paymentWindows=[
    {method:"first",class:"regular" as const,min:14400,default:86400,ceil:172800},
    {method:"second",class:"instant" as const,min:14400,default:14400,ceil:86400},
  ];
  const policy={fundingWindows:{instant,regular,slow:regular},paymentWindows};
  assert.equal(makerFundingPolicy(["first"],policy),regular);
  assert.equal(makerFundingPolicy(["first","second"],policy),instant);
  assert.equal(makerFundingPolicy(["second"],policy),instant);
  assert.equal(makerFundingPolicy(["second"]),undefined);
});

test("slow-only offers use their own funding menu and mixed offers use the fastest category",()=>{
  const instant={choices:[9000],default:9000},regular={choices:[10800],default:10800},slow={choices:[12600,86400],default:12600};
  const paymentWindows=[
    {method:"cash-deposit",class:"slow" as const,min:14400,default:86400,ceil:172800},
    {method:"ach",class:"regular" as const,min:14400,default:86400,ceil:172800},
    {method:"wise",class:"instant" as const,min:14400,default:14400,ceil:86400},
  ];
  const policy={fundingWindows:{instant,regular,slow},paymentWindows};
  assert.equal(makerFundingPolicy(["cash-deposit"],policy),slow);
  assert.equal(makerFundingPolicy(["cash-deposit","unknown"],policy),undefined);
  assert.equal(makerFundingPolicy(["cash-deposit","ach"],policy),regular);
  assert.equal(makerFundingPolicy(["ach","cash-deposit"],policy),regular);
  assert.equal(makerFundingPolicy(["cash-deposit","wise","ach"],policy),instant);
  for(const valid of [7200,9000,12600,86400])assert.equal(validFundingWindow(valid),true);
  for(const invalid of [3600,7201,21601,88200])assert.equal(validFundingWindow(invalid),false);
});

test("the signed method's chat window can be shorter or longer than payment",()=>{
  const paymentReadyAt=1700000000,deadline=paymentReadyAt+86400;
  const paymentOptions=[
    {method:"wise",class:"instant" as const,seconds:86400,chatSeconds:3600},
    {method:"ach",class:"regular" as const,seconds:86400,chatSeconds:172800},
  ];
  const d={paymentReadyAt,deadline,paymentOptions,paymentMethod:"wise"};
  assert.equal(chatDeadline(d),paymentReadyAt+3600);
  assert.equal(chatDeadline({...d,paymentMethod:"ach"}),paymentReadyAt+172800);
  assert.equal(chatDeadline({...d,paymentOptions:[{...paymentOptions[0],chatSeconds:undefined}]}),deadline);
  assert.equal(chatDeadline({paymentOptions,paymentMethod:"ach"}),undefined);
  assert.equal(coverageWindow(paymentOptions,ESCROW_RESERVE),172800+ESCROW_RESERVE);
  assert.equal(coverageWindow([paymentOptions[0]],ESCROW_RESERVE),86400+ESCROW_RESERVE);
});
