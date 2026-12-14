import assert from "node:assert/strict";
import test from "node:test";
import {validFundingWindow} from "./terms";
import {chatDeadline,coverageWindow, ESCROW_RESERVE, makerFundingPolicy, paymentTiming} from "./payment-timing";

const seconds = (iso:string) => Date.parse(iso) / 1000;

test("SEPA spans exactly 48 elapsed hours across a weekend",()=>{
  const start=seconds("2026-03-06T17:00:00Z");
  assert.deepEqual(paymentTiming("sepa",14400,start),{deadline:start+48*3600,sendBy:0});
});

test("mixed offers reserve for the longest applicable rule", () => {
  const instant = 4 * 3600, twoDays = 2 * 86400, sevenDays = 7 * 86400;
  const fast={method:"sepa-instant",class:"instant" as const,seconds:instant};
  const regular={method:"sepa",class:"regular" as const,seconds:twoDays};
  const wire={method:"swift",class:"slow" as const,seconds:sevenDays};
  assert.equal(coverageWindow([fast]),instant+ESCROW_RESERVE);
  assert.equal(coverageWindow([fast,regular]),twoDays+ESCROW_RESERVE);
  assert.equal(coverageWindow([regular,wire]),sevenDays+ESCROW_RESERVE);
});

test("a mixed offer uses the coordinator's instant funding choices and default", () => {
  const instant={choices:[7200,9000,10800],default:7200};
  const other={choices:[10800,14400],default:14400};
  const paymentWindows=[
    {method:"first",class:"regular" as const,min:14400,default:86400,ceil:172800},
    {method:"second",class:"instant" as const,min:14400,default:14400,ceil:86400},
  ];
  const policy={fundingWindows:{instant,other},paymentWindows};
  assert.equal(makerFundingPolicy(["first"],policy),other);
  assert.equal(makerFundingPolicy(["first","second"],policy),instant);
  assert.equal(makerFundingPolicy(["second"],policy),instant);
  assert.equal(makerFundingPolicy(["second"]),undefined);
});

test("slow-only offers use their own funding menu and mixed offers use the fastest category",()=>{
  const instant={choices:[9000],default:9000},other={choices:[10800],default:10800},slow={choices:[12600,86400],default:12600};
  const paymentWindows=[
    {method:"cash",class:"slow" as const,min:14400,default:86400,ceil:172800},
    {method:"ach",class:"regular" as const,min:14400,default:86400,ceil:172800},
    {method:"wise",class:"instant" as const,min:14400,default:14400,ceil:86400},
  ];
  const policy={fundingWindows:{instant,other,slow},paymentWindows};
  assert.equal(makerFundingPolicy(["cash"],policy),slow);
  assert.equal(makerFundingPolicy(["cash"],{...policy,fundingWindows:{instant,other}}),other);
  assert.equal(makerFundingPolicy(["cash","ach"],policy),other);
  assert.equal(makerFundingPolicy(["ach","cash"],policy),other);
  assert.equal(makerFundingPolicy(["cash","wise","ach"],policy),instant);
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
  assert.equal(coverageWindow(paymentOptions),172800+ESCROW_RESERVE);
  assert.equal(coverageWindow([paymentOptions[0]]),86400+ESCROW_RESERVE);
});
