import assert from "node:assert/strict";
import test from "node:test";
import {coverageWindow, ESCROW_RESERVE, makerFundingPolicy, paymentTiming} from "./payment-timing";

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
