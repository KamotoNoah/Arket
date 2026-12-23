import {test} from "node:test";
import assert from "node:assert/strict";
import {exitDuration,exitProgress,exitSequence} from "./exit-timing";

test("exit estimates use the saved delay and round short waits up to minutes",()=>{
 assert.equal(exitDuration(605184),"7 days");
 assert.equal(exitDuration(2048),"35 minutes");
 assert.equal(exitDuration(4800),"1 hour 20 minutes");
 assert.equal(exitDuration(60),"1 minute");
 assert.equal(exitDuration(90000),"1 day 1 hour");
});

const locks=[{txid:"first"},{txid:"second"}];
const progress=(stage:string,step=2,txid="parent")=>exitProgress({stage,step,total:22,txid},2048,locks);

test("the last step pays the ruling even when no earlier steps are needed",()=>{
 assert.equal(exitSequence(1),"Only the payout step is needed.");
 assert.match(exitSequence(2),/The first step moves escrow/);
 assert.match(exitSequence(22),/The first 21 steps move escrow.*last step pays the ruling/);
});

test("a handoff and intermediate confirmations are not payout confirmations",()=>{
 const pending=exitProgress(undefined,605184,locks);
 assert.match(pending.message,/both escrow outputs confirm.*about 7 days/);
 assert.doesNotMatch(pending.title,/Step/);
 const earlier=progress("confirming");
 assert.equal(earlier.title,"Step 2 of 22 · Moving escrow on-chain");
 assert.match(earlier.message,/can take hours/);
 assert.match(progress("checking").title,/Checking earlier transactions/);
 assert.match(progress("fee").message,/hours or days/);
});

test("the final step can still be waiting for escrow confirmation or maturity",()=>{
 assert.match(progress("confirming",22,"second").title,/Moving escrow/);
 const delay=progress("delay",22,"first");
 assert.match(delay.message,/about 35 minutes/);
 assert.doesNotMatch(delay.message,/left|remaining/);
 assert.equal(progress("confirming",22,"payout").title,"Step 22 of 22 · Confirming the payout");
});

test("a spent input pauses the exit without asking for more fees or mislabeling the source",()=>{
 const unknown=progress("unknown_spender"),conflict=progress("conflict");
 for(const status of [unknown,conflict]){
  assert.equal(status.title,"Step 2 of 22 · Exit paused");
  assert.ok(status.paused);
  assert.match(status.message,/Don’t send more money/);
 }
 assert.equal(unknown.link,"View original transaction");
 assert.equal(conflict.link,"View conflicting transaction");
});
