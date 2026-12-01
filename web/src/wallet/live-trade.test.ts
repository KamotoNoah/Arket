import {test} from "node:test";
import assert from "node:assert/strict";
import {tradeOptions} from "../../../scripts/live-trade";
const approved=["--mutinynet-owner-authorized"];
test("trade runner defaults to the development coordinator and a standard release",()=>{
 assert.equal(tradeOptions(approved).url,"http://127.0.0.1:8195");assert.equal(tradeOptions(approved).makerRole,"buyer");assert.equal(tradeOptions(approved).outcome,"release");
 assert.equal(tradeOptions([...approved,"--maker=seller","--resume"]).resume,true);
 assert.equal(tradeOptions([...approved,"--maker=seller","--pair-only"]).pairOnly,true);
 assert.throws(()=>tradeOptions([...approved,"--pair-only","--outcome=cancel"]),/Pairing-only/);
});
test("trade runner rejects unsupported setup modes, network scope and missing dispute authority",()=>{
 assert.throws(()=>tradeOptions([]),/authorization/);
 for(const option of ["--replicas=wss://example.org,wss://example.net","--checkpoint-only=abc","--reconcile-only","--maker=arbiter","--outcome=split","--url=https://example.org","--url=http://127.0.0.1:8195/path","--outcome=dispute-buyer"])
  assert.throws(()=>tradeOptions([...approved,option]));
 assert.equal(tradeOptions([...approved,"--outcome=dispute-seller","--arbiter-key=/fixture/key"]).outcome,"dispute-seller");
});
test("renewal preparation stops before arbiter access and requires dedicated dispute profiles",()=>{
 const prepare=[...approved,"--stop-before-review","--outcome=dispute-buyer"];
 assert.throws(()=>tradeOptions(prepare),/dedicated/);
 assert.throws(()=>tradeOptions([...prepare,"--profiles=/fixture/profiles","--stop-after-ruling"]),/Stopping before review/);
 assert.equal(tradeOptions([...prepare,"--profiles=/fixture/profiles"]).stopBeforeReview,true);
});
