import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {deriveKeys,newPhrase} from "./keys";
import {getSecret,tradeUpdateRead} from "./storage";

test("trade update read positions stay encrypted, monotonic and account scoped",async()=>{
  const phrase=newPhrase(),keys=deriveKeys(phrase),other=deriveKeys(newPhrase());
  const trade=crypto.randomUUID(),guard=()=>{};
  await tradeUpdateRead(keys,{baseline:"100"},guard);
  await Promise.all([
    tradeUpdateRead(keys,{trade,through:"109"},guard),
    tradeUpdateRead(keys,{baseline:"150"},guard),
    tradeUpdateRead(keys,{trade,through:"105"},guard),
  ]);
  assert.deepEqual(await tradeUpdateRead(deriveKeys(phrase),undefined,guard),{baseline:"100",trades:{[trade]:"109"}});
  assert.deepEqual(await tradeUpdateRead(other,undefined,guard),{trades:{}});
  const raw=await getSecret(keys.accountID,"settings:trade-updates");
  assert.ok(raw&&!new TextDecoder().decode(raw).includes(trade));
});
