import assert from "node:assert/strict";
import test from "node:test";
import {checkFundingDates, coverageWindow, ESCROW_RESERVE, paymentTiming} from "./payment-timing";

const seconds = (iso:string) => Date.parse(iso) / 1000;

test("SEPA uses Brussels banking dates, including TARGET holidays and DST", () => {
  for (const [start, send, close] of [
    ["2026-03-06T17:00:00Z", "2026-03-09T08:00:00Z", "2026-03-10T17:00:00Z"],
    ["2026-04-02T16:00:00Z", "2026-04-07T07:00:00Z", "2026-04-08T16:00:00Z"],
    ["2026-03-27T17:00:00Z", "2026-03-30T07:00:00Z", "2026-03-31T16:00:00Z"]
  ]) assert.deepEqual(paymentTiming("sepa", 14_400, seconds(start)), {
    sendBy:seconds(send), deadline:seconds(close)
  });
  for (const at of ["2024-12-31T18:00:00Z", "2026-04-02T15:59:59Z", "2030-03-01T09:00:00Z"]) {
    assert.throws(() => paymentTiming("sepa", 14_400, seconds(at)), /unavailable/);
  }
});

test("mixed offers reserve for the longest applicable rule", () => {
  const instant = 4 * 3600, sixDays = 6 * 86400, sevenDays = 7 * 86400;
  assert.equal(coverageWindow(["sepa-instant"], 48*3600, undefined, instant), instant + ESCROW_RESERVE);
  assert.equal(coverageWindow(["sepa-instant", "sepa"], instant), sixDays + ESCROW_RESERVE);
  assert.equal(coverageWindow(["sepa", "swift"], instant, {
    route:"Fixture route", currency:"EUR", hours:168
  }), sevenDays + ESCROW_RESERVE);
});

test("SEPA funding across Brussels midnight checks both possible start dates",()=>{
  const start=seconds("2026-04-01T21:30:00Z");
  checkFundingDates(start,start+1799);
  assert.throws(()=>checkFundingDates(start,start+1800),/unavailable/);
});
