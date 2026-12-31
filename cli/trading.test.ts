import assert from "node:assert/strict";
import { test } from "node:test";
import { expect } from "@playwright/test";
import { ArkAddress } from "@arkade-os/sdk";
import { boardingFixture } from "../web/test/boarding-fixture";
import { readTradeDetails } from "../web/src/trade/lifecycle";
import type { ActivityList } from "../web/src/wallet/activity";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { session } from "./session.ts";
import { validate } from "./commands.ts";

type Trade = { id: string; state: string; role?: string };
type Wait = Trade & { changed: boolean; cursor: string; revision: string; update?: {action: string; source: string} };

// Same disposable PostgreSQL, local relay and synthetic Ark provider as the
// browser suite. Both wallets use temporary Chromium profiles and the real CLI.
for (const [role, outcome] of [["buyer", "completed"], ["seller", "refunded"], ["seller", "offline"], ["buyer", "offline"]] as const)
test(outcome === "offline" ? (role==="buyer"
  ? "MCP automatic buy opens chat offline, restores a cancelled request and settles after CLI approval"
  : "MCP publication funds a CLI buyer's match while the seller is offline") :
  `terminal trade with the ${role} as maker ends in ${outcome === "completed" ? "release" : "a cooperative refund"}`, {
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
    async function call<T=Trade>(op:string,args:Record<string,string>={},signal?:AbortSignal){
      const result = await app.run(op,args,false,signal);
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
    async function publishAutomatically(id:string){
      const agent=session(config,{wallet:name,mcp:true,allowActions:true},{
        password:async()=>password, backup:async()=>assert.fail(), phrase:async()=>assert.fail(), approve:async()=>assert.fail(),
      });
      try{
        const args={id,automatic:"true"};
        const {review,approval}=await agent.run("offer.publish",args) as {review:{details:{autoPairLimitSats?:string;automaticPairing?:boolean}};approval:string};
        if(role==="buyer"){
          assert.equal(review.details.automaticPairing,true);
          assert.equal(review.details.autoPairLimitSats,undefined);
        }else assert.equal(review.details.autoPairLimitSats,"110000");
        const published=await agent.run("offer.publish",{...args,approval}) as Trade;
        assert.equal(published.state,"listed");
      }finally{await agent.close();}
    }
    return {call, fund, publishAutomatically, close:app.close};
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
  if (outcome === "offline") await maker.publishAutomatically(ref.id);
  else assert.equal((await maker.call("offer.publish", ref)).state, "listed");
  const activity = async () => (await maker.call<ActivityList>("history")).items.filter(row => row.tradeID === ref.id);
  assert.ok((await activity()).some(row => row.kind === "Trade lock" && row.amount === 5000));
  await maker.close();
  const [buyer, seller] = role === "buyer" ? [maker, taker] : [taker, maker];
  const book = await taker.call<{ items: Trade[] }>("book", { currency: "USD" });
  assert.ok(book.items.some(item => item.id === ref.id));
  assert.equal((await taker.call<Trade>("offer.show", ref)).id, ref.id);
  await taker.fund();
  const beforeTake = fixture.calls.submitArk;
  await taker.call("offer.take", ref);
  await taker.close();
  assert.equal(validate("trade.wait", ref).effect, false);
  const transfers = () => [fixture.calls.submitArk, fixture.calls.finalizeArk, fixture.calls.bitcoinBroadcast];
  if (outcome === "offline") {
    // Neither wallet needs to stay open for pairing.
    await fixture.monitorEscrow();
    if(role==="buyer"){
      await expect.poll(async()=>readTradeDetails(await fixture.trade(ref.id)).makerBondPaired,{timeout:30_000}).toBe(true);
      const paired=await fixture.trade(ref.id),terms=readTradeDetails(paired);
      assert.equal(paired.state,"funded");
      assert.equal(terms.paymentReadyAt,terms.matchedAt);
      assert.ok(terms.timingProof);
      assert.equal(terms.payout,undefined);
      assert.equal(fixture.serviceCalls.some(c=>c.trade===ref.id&&c.action==="payout"),false);
      const view=await seller.call<{actions:string[]}>("trade.show",ref);
      assert.ok(view.actions.includes("trade.message")&&!view.actions.includes("trade.cancel-early"));
      assert.equal((await seller.call<{status:string}>("trade.message",{...ref,text:"Synthetic transfer reference"})).status,"delivered");
      assert.equal((await seller.call("trade.cancel",ref)).state,"cancelling");
      assert.equal((await seller.call("trade.retract",ref)).state,"funded");
      const restored=readTradeDetails(await fixture.trade(ref.id));
      assert.deepEqual(restored.timingProof,terms.timingProof);
      assert.equal(restored.payout,undefined);
      assert.match((await buyer.call<{next:string}>("trade.show",ref)).next,/trade sync.*before paying/);
      assert.equal(readTradeDetails(await fixture.trade(ref.id)).payout,undefined);
    }
  } else if (role === "seller") {
    // The seller still owes the sale funds. Reading the latest event must
    // leave that transfer for the separately approved lock command.
    const before = transfers();
    const latest = await seller.call<Wait>("trade.wait", { ...ref, after: "0", timeout: "5" });
    assert.equal(latest.changed, true);
    assert.equal(latest.role, "seller");
    assert.equal(latest.state, "matched");
    assert.deepEqual(transfers(), before);
    await seller.call("trade.lock", ref);
  }
  await seller.close();
  // A single approved sync must cover the buyer's exact payout even if
  // the payment window opened while the wallet was away.
  assert.equal((await buyer.call("trade.sync", ref)).state, "funded");
  const state = async () => (await buyer.call<Trade>("trade.show", ref)).state;
  await expect.poll(state, { timeout: 30_000 }).toBe("funded");
  const beforeCheck=transfers();
  const escrow=await buyer.call<{checkedAt:number;outputs:{sats:string}[]}>("trade.escrow",ref);
  assert.ok(escrow.checkedAt);
  assert.deepEqual(escrow.outputs.map(o=>o.sats).sort(),["105000","5000"]);
  assert.deepEqual(transfers(),beforeCheck);
  if (outcome === "offline") {
    const funded=readTradeDetails(await fixture.trade(ref.id));
    assert.ok(funded.makerBondPaired);
    const operation=funded.locks[0].txid;
    if(role==="buyer"){
      assert.ok(funded.payout);
      assert.equal(fixture.serviceCalls.filter(c=>c.trade===ref.id&&c.operation==="command"&&c.action==="replace_payout").length,1);
      assert.deepEqual(funded.offlinePairing,{limitSats:"0",joint:true,operation});
      assert.deepEqual(funded.locks.map(({txid,vout})=>[txid,vout]),[[operation,0],[operation,1]]);
      assert.equal(fixture.calls.submitArk,beforeTake+1);
    }else{
      assert.deepEqual(funded.offlinePairing,{limitSats:"110000",operation});
      assert.equal(fixture.calls.submitArk,beforeTake+2);
    }
    assert.equal(fixture.serviceCalls.some(c=>c.trade===ref.id&&c.operation==="command"&&c.action==="pair_bond"),false);
    assert.deepEqual(fixture.calls.errors,[]);
    if(role==="buyer"){
      const chat=await buyer.call<{messages:{text:string}[]}>("trade.chat",ref);
      assert.ok(chat.messages.some(m=>m.text==="Synthetic transfer reference"));
      assert.equal((await buyer.call("trade.paid",ref)).state,"payment_sent");
      await buyer.close();
      await seller.call("trade.release",ref);
      await expect.poll(async()=>(await fixture.trade(ref.id)).state,{timeout:30_000}).toBe("completed");
      assert.deepEqual(fixture.calls.errors,[]);
    }
    return;
  }
  async function checkTrades(state: string, history = "false") {
    for (const [session, role] of [[buyer, "buyer"], [seller, "seller"]] as const) {
      const { items } = await session.call<{ items: Trade[] }>("trades", { history });
      assert.ok(items.some(row => row.id === ref.id && row.role === role && row.state === state));
    }
  }
  await checkTrades("funded");
  if (outcome === "completed") {
    const before = transfers();
    const start = performance.now();
    const idle = await buyer.call<Wait>("trade.wait", { ...ref, timeout: "1" });
    assert.equal(idle.changed, false);
    assert.ok(performance.now() - start >= 900, "the wait returned before its timeout");
    assert.equal(idle.id, ref.id);
    assert.equal(idle.state, "funded");
    assert.equal(idle.role, "buyer");
    assert.match(idle.cursor, /^[1-9][0-9]*$/);
    assert.equal(idle.revision, (await fixture.trade(ref.id)).revision);

    // Start the peer action only once the watch has read its cursor. If
    // subscription fails, propagate the wait's own error or deadline.
    async function whileWatching<T>(action: () => Promise<T>, signal?: AbortSignal) {
      let ready!: () => void;
      const subscribed = new Promise<void>(resolve => { ready = resolve; });
      const stop = fixture.serviceHook(async (request, phase) => {
        if (phase === "reply" && request.operation === "changes" && JSON.parse(request.payload).after !== undefined) ready();
      });
      const waiting = buyer.call<Wait>("trade.wait", { ...ref, timeout: "15" }, signal);
      try {
        await Promise.race([subscribed, waiting.then(() => assert.fail("trade.wait ended before watching changes"))]);
        return await Promise.all([waiting, action()]);
      } finally { stop(); }
    }
    const controller = new AbortController();
    await assert.rejects(whileWatching(async () => controller.abort(), controller.signal), {name: "AbortError"});

    const text = "Synthetic payment details";
    const [notice, sent] = await whileWatching(() => seller.call<{ status: string }>("trade.message", { ...ref, text }));
    assert.equal(sent.status, "delivered");
    await seller.close();
    assert.equal(notice.changed, true);
    assert.equal(notice.id, ref.id);
    assert.equal(notice.revision, idle.revision);
    assert.ok(BigInt(notice.cursor) > BigInt(idle.cursor));
    assert.equal(notice.update?.action, "chat");
    assert.equal(notice.update?.source, "peer");
    assert.ok(!JSON.stringify(notice).includes(text));
    // The same message is discoverable even if it arrived between calls.
    const replay = await buyer.call<Wait>("trade.wait", { ...ref, after: idle.cursor, timeout: "5" });
    assert.deepEqual(replay, notice);
    assert.deepEqual(transfers(), before);
    const chat = await buyer.call<{ messages: { text: string }[] }>("trade.chat", ref);
    assert.ok(chat.messages.some(m => m.text === text));
    assert.equal((await buyer.call("trade.paid", ref)).state, "payment_sent");
    await buyer.close();
    await seller.call("trade.release", ref);
  } else {
    const prior = await buyer.call<Wait>("trade.wait", {...ref, after:"0"});
    assert.equal((await seller.call("trade.cancel", ref)).state, "cancelling");
    // Deliver the pre-cancel head once, as if the peer's cancellation
    // committed just before the wait's final participant read.
    const stop = fixture.serviceHook(async (request, phase) => {
      if(phase!=="request"||request.operation!=="changes"||!JSON.parse(request.payload).heads)return;
      stop();
      await fixture.fulfillService(request,200,{cursor:prior.cursor,updates:[{
        seq:prior.cursor,trade_id:ref.id,state:"funded",viewer_role:"buyer",source:"you",action:"payout",
      }]});
      return false;
    });
    try {
      const current = await buyer.call<Wait>("trade.wait", {...ref, after:"0"});
      assert.equal(current.state,"cancelling");
      assert.equal(current.update?.action,"cancel");
      assert.ok(BigInt(current.cursor)>BigInt(prior.cursor));
    } finally { stop(); }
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
