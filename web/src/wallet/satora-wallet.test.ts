import assert from "node:assert/strict";
import {test} from "node:test";
import {swapCreationRefusal} from "./satora-wallet";
import {WalletRefusal} from "./types";

test("a swap refused for an existing payment hash names the cause without the provider body",()=>{
  const refusal=swapCreationRefusal(new Error('Failed to create swap: {"error":"a swap with this payment hash exists already"}'));
  assert.ok(refusal instanceof WalletRefusal);
  assert.equal(refusal.message,"This invoice already has a payment started at the Lightning service, so this wallet cannot start another. Ask for a new invoice.");
});

test("any other swap creation failure stays a closed, displayable refusal",()=>{
  for(const error of [new Error("Failed to create swap: {\"error\":\"private provider detail\"}"),new TypeError("fetch failed"),undefined,"boom"])
    assert.equal(swapCreationRefusal(error).message,"Satora could not prepare the invoice. Try again when connected.");
  assert.equal(swapCreationRefusal(undefined).name,"Error");
});
