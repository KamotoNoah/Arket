import assert from "node:assert/strict";
import { test } from "node:test";
import { expect } from "@playwright/test";
import { ArkAddress } from "@arkade-os/sdk";
import { boardingFixture } from "../web/test/boarding-fixture";
import type { ActivityList } from "../web/src/wallet/activity";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { session } from "./session.ts";
import { validate } from "./commands.ts";

type Trade = { id: string; state: string; role?: string };

// Same disposable PostgreSQL, local relay and synthetic Ark provider as the
// browser suite. Both wallets use temporary Chromium profiles and the real CLI.
for (const [role, outcome] of [["buyer", "completed"], ["seller", "refunded"]] as const)
test(`terminal trade with the ${role} as maker ends in ${outcome === "completed" ? "release" : "a cooperative refund"}`, {
  skip: !process.env.ARKET_TEST_DATABASE_URL, timeout: 180_000,
}, async t => {
  const fixture = await boardingFixture();
  const home = await mkdtemp(join(tmpdir(),"arket-trades-"));
  const previous = process.env.ARKET_CLI_HOME;
  process.env.ARKET_CLI_HOME = home;
  const config = {origin:fixture.url,network:"mutinynet",coordinator:"arket-local-v1",release:null} as const;
  function trader(name:string){
    const password = crypto.randomUUID();
    const reviews: string[] = [];
    const app = session(config,{},{
      password:async()=>password, backup:async()=>{}, phrase:async()=>assert.fail(),
      approve:async review=>{reviews.push((review as {action:string}).action);},
    });
    async function call<T=Trade>(op:string,args:Record<string,string>={}){
      const result = await app.run(op,args);
      assert.deepEqual(reviews.splice(0),validate(op,args).effect?[op]:[]);
      return result as T;
    }
    async function fund(){
      await call("wallet.create",{name});
      const {address} = await call<{address:string}>("receive");
      await fixture.fundVirtual(ArkAddress.decode(address).pkScript,250_000);
      await expect.poll(async () => (await call<{availableSats:string}>("balance")).availableSats,
        {timeout:30_000}).toBe("250000");
    }
    return {call, fund, close:app.close};
  }
  const maker = trader("maker"), taker = trader("taker");
  t.after(async () => {
    if(previous===undefined)delete process.env.ARKET_CLI_HOME;else process.env.ARKET_CLI_HOME=previous;
    try { await Promise.all([maker.close(),taker.close()]); }
    finally { await fixture.close(); await rm(home,{recursive:true,force:true}); }
  });

  const { methods } = await maker.call<{ methods: string[] }>("market.policy", { currency: "USD" });
  assert.ok(methods.includes("ach"));
  await maker.fund();
  const draft = await maker.call("offer.create", { role, currency: "USD", amount: "100", method: "ach" });
  assert.equal(draft.state, "draft");
  assert.equal(fixture.calls.submitArk, 0);
  const ref = { id: draft.id };
  // Separate CLI invocations must continue using only saved state.
  await maker.close();
  assert.equal((await maker.call("offer.publish", ref)).state, "listed");
  const activity = async () => (await maker.call<ActivityList>("history")).items.filter(row => row.tradeID === ref.id);
  assert.ok((await activity()).some(row => row.kind === "Trade lock" && row.amount === 5000));
  await maker.close();
  const [buyer, seller] = role === "buyer" ? [maker, taker] : [taker, maker];
  const book = await taker.call<{ items: Trade[] }>("book", { currency: "USD" });
  assert.ok(book.items.some(item => item.id === ref.id));
  assert.equal((await taker.call<Trade>("offer.show", ref)).id, ref.id);
  await taker.fund();
  await taker.call("offer.take", ref);
  await taker.close();
  if (role === "seller") await seller.call("trade.lock", ref);
  await seller.close();
  await buyer.call("trade.sync", ref);
  const state = async () => (await buyer.call<Trade>("trade.show", ref)).state;
  await expect.poll(state, { timeout: 30_000 }).toBe("funded");
  async function checkTrades(state: string, history = "false") {
    for (const [session, role] of [[buyer, "buyer"], [seller, "seller"]] as const) {
      const { items } = await session.call<{ items: Trade[] }>("trades", { history });
      assert.ok(items.some(row => row.id === ref.id && row.role === role && row.state === state));
    }
  }
  await checkTrades("funded");
  if (outcome === "completed") {
    const text = "Synthetic payment details";
    const sent = await seller.call<{ status: string }>("trade.message", { ...ref, text });
    assert.equal(sent.status, "delivered");
    await seller.close();
    const chat = await buyer.call<{ messages: { text: string }[] }>("trade.chat", ref);
    assert.ok(chat.messages.some(m => m.text === text));
    assert.equal((await buyer.call("trade.paid", ref)).state, "payment_sent");
    await buyer.close();
    await seller.call("trade.release", ref);
  } else {
    assert.equal((await seller.call("trade.cancel", ref)).state, "cancelling");
    await buyer.call("trade.refund", ref);
    await seller.close();
    // The buyer agreed remotely. The seller must now execute that refund.
    await seller.call("trade.sync", ref);
  }
  await expect.poll(state, { timeout: 30_000 }).toBe(outcome);
  assert.equal((await fixture.trade(ref.id)).state, outcome);
  await checkTrades(outcome, "true");
  await expect.poll(async () => (await activity()).some(row => row.kind === "Trade" && row.status === "completed"),
    { timeout: 30_000 }).toBe(true);
  assert.deepEqual(fixture.calls.errors, []);
});
