import assert from "node:assert/strict";
import {test,type TestContext} from "node:test";
import {labOfferPolicy} from "../web/src/dev/offer-policy";
import {labFixture,labRate,LAB_TIME,type SceneID} from "../web/src/dev/trade-scenes";
import type {Trade} from "../web/src/protocol";
import {disputeCryptoFixture,paidTradeFixture,paymentCommandFixture,renewEscrowFixture,signDirectFixture,tradeCryptoFixture} from "../web/test/trade-fixture";
import {readTradeDetails} from "../web/src/trade/lifecycle";
import {wallet} from "../web/src/wallet/client";
import {market,participantPage} from "./market";
import {draftTerms,policyView,room} from "./market-view";

test("an omitted premium uses the fixed market price adjustment for both ends of a range",()=>{
  const policy={...labOfferPolicy,offerLimits:{...labOfferPolicy.offerLimits,minPremiumBps:250,maxPremiumBps:250}};
  const args={role:"seller",currency:"eur",amount:"102.50",minimum:"51.25",method:"sepa-instant,sepa"};
  const rate=labRate("EUR");
  const prepare=(change:Record<string,string>={})=>draftTerms({...args,...change},policy,rate,"sample");
  const terms=prepare();
  assert.deepEqual(terms,prepare({premium:"2.50"}));
  assert.equal(terms.principal,"100000");
  assert.equal(terms.minimum,"50000");
  assert.equal(terms.premiumBps,250);
  assert.equal(terms.publicDuration,policy.offerLimits.defaultListing);
  assert.equal(terms.fundingWindow,policy.fundingWindows.instant.default);
  assert.deepEqual(terms.paymentOptions.map(p=>p.seconds),[21600,172800]);
  for(const premium of ["0","2.49","2.51",""])assert.throws(()=>prepare({premium}),/premium/);
  assert.throws(()=>prepare({currency:"USD"}),/payment method/);
  assert.throws(()=>prepare({minimum:"200"}),/range/);
  assert.throws(()=>prepare({method:"sepa,sepa"}),/payment method/);
  assert.throws(()=>prepare({funding:"60"}),/windows/);
  assert.throws(()=>prepare({duration:"60"}),/duration/);
  assert.throws(()=>prepare({amount:"120.555"}),/decimal/);
});

test("custom options preserve the signed name and use the current category window",()=>{
  const policy={...labOfferPolicy,offerLimits:{...labOfferPolicy.offerLimits,methods:["custom","sepa","ach"]},
    paymentWindows:labOfferPolicy.paymentWindows.filter(rule=>rule.method!=="ach")
      .map(rule=>rule.method==="custom"?{...rule,default:108000,chatSeconds:43200}:rule)};
  assert.deepEqual(policyView(policy,"USD").methods,["custom"]);
  const draft=(method:string)=>draftTerms({role:"buyer",amount:"100",currency:"EUR",description:"  Verify reference  ",method},
    policy,labRate("EUR"),"sample");
  const named=draft("custom:First\\, Last,sepa");
  assert.deepEqual(named.paymentOptions,[
    {method:"custom:First, Last",class:"regular",seconds:108000,chatSeconds:43200},
    {method:"sepa",class:"regular",seconds:172800,chatSeconds:undefined},
  ]);
  assert.equal(named.contractDescription,"Verify reference");
  for(const method of ["custom","custom:Bad|name","custom:Bank,custom:bank","ach","wise"])
    assert.throws(()=>draft(method));
});

test("available actions distinguish maker, taker, timeout, cancellation and dispute stages",()=>{
  function actions(scene:SceneID,viewer:"buyer"|"seller",maker:"buyer"|"seller"="seller"){
    const {trade,actor}=labFixture({scene,viewer,maker});
    return room(trade,actor,LAB_TIME).actions;
  }
  assert.ok(actions("draft","seller").includes("offer.publish"));
  assert.ok(actions("paused","seller").includes("offer.resume"));
  assert.ok(actions("matched","seller").includes("trade.lock"));
  assert.ok(!actions("matched","seller").includes("trade.cancel"));
  assert.ok(actions("maker-absent","buyer").includes("trade.close-funding"));
  assert.ok(!actions("maker-absent","buyer").includes("trade.cancel-early"));
  assert.ok(!actions("maker-absent","seller").includes("trade.cancel-early"));
  assert.ok(actions("funded","buyer").includes("trade.paid"));
  assert.ok(!actions("funded","seller").includes("trade.paid"));
  assert.ok(actions("payment_sent","seller").includes("trade.release"));
  assert.ok(actions("cancel-requested","buyer").includes("trade.retract"));
  assert.ok(actions("cancel-received","buyer").includes("trade.refund"));
  assert.ok(actions("early-cancelled","buyer").includes("trade.return-cancelled"));
  assert.ok(!actions("early-cancelled","seller").includes("trade.return-cancelled"));
  assert.ok(actions("disputed","seller").includes("trade.chat"));
  assert.ok(!actions("disputed","seller").includes("trade.message"));
  assert.ok(actions("disputed","seller").includes("trade.evidence"));
  assert.ok(actions("ruling-buyer","buyer").includes("trade.accept-ruling"));
  assert.ok(!actions("ruling-buyer","seller").includes("trade.accept-ruling"));
  assert.deepEqual(actions("completed","seller"),[]);
  for(const viewer of ["buyer","seller"] as const){
    const {trade,actor}=labFixture({scene:"refunding",viewer,maker:"seller"});
    assert.match(room(trade,actor,LAB_TIME).next??"",viewer==="buyer"?/Wait for the seller/:/Run trade sync/);
  }
});

test("maker guidance offers renewal only after expiry and never under a retired key",()=>{
  for(const scene of ["listed","paused","withdrawn"] as const)for(const scenario of ["loaded","retired"] as const){
    const {trade,actor}=labFixture({scene,maker:"buyer",viewer:"buyer",scenario});
    const end=readTradeDetails(trade).publicUntil!*1000;
    const offers=(at:number)=>room(trade,actor,at).actions.filter(name=>name.startsWith("offer."));
    const withdrawal=scene==="withdrawn"?[]:["offer.withdraw"];
    const change=scene==="listed"?"offer.pause":"offer.resume";
    assert.deepEqual(offers(end-1),scenario==="loaded"&&scene!=="withdrawn"?[change,...withdrawal]:withdrawal);
    assert.deepEqual(offers(end),scenario==="loaded"?["offer.renew",...withdrawal]:withdrawal);
  }
  const {trade,actor}=labFixture({scene:"draft",maker:"seller",viewer:"seller",scenario:"retired"});
  assert.deepEqual(room(trade,actor,LAB_TIME).actions,["offer.discard","trade.sync"]);
});

test("one failed persona grant leaves other saved trades and partial status visible",async t=>{
  const {trade,actor}=labFixture({scene:"funded",viewer:"buyer",maker:"buyer"});
  t.mock.method(wallet,"snapshot",()=>({sessionActor:"session"}));
  t.mock.method(wallet,"tradeIDs",async()=>({tradeIDs:["unavailable",trade.id]}));
  t.mock.method(wallet,"authorizeTrade",async (id:string)=>{
    if(id!==trade.id)throw new Error("authorization failed");
    return actor;
  });
  t.mock.method(wallet,"service",async()=>({status:200,payload:JSON.stringify({trades:[trade]})}));
  const page=await participantPage({},"session");
  assert.ok(page.partial);
  assert.deepEqual(page.unavailableTradeIDs,["unavailable"]);
  assert.equal(page.actors.get(trade.id),actor);
  assert.equal(page.trades.length,1);
});

function tradeSession(t:TestContext,trade:Trade,actor?:string){
  t.mock.method(wallet,"prepareMarketplace",async()=>{});
  t.mock.method(wallet,"service",async (op:string)=>{
    assert.ok(op==="authenticate"||op==="trade");
    return {status:200,payload:JSON.stringify(op==="trade"?trade:{})};
  });
  if(actor)t.mock.method(wallet,"tradeIdentity",async()=>({actor}));
  return ()=>({status:"unlocked" as const,connected:true,sessionActor:"test-session"});
}

for(const maker of ["buyer","seller"] as const)test(`payment review binds the buyer's approval before renewal, maker ${maker}`,async t=>{
  const f=await tradeCryptoFixture(maker);
  t.after(()=>f.close());
  delete f.data.releaseConsent;
  await paymentCommandFixture(f);
  await signDirectFixture(f);
  const state=tradeSession(t,f.trade,f.buyerMember.actor);
  const action=t.mock.method(wallet,"tradeAction",async()=>assert.fail("Unexpected signing request"));
  const args={id:f.trade.id};
  const {review,bind}=await market("trade.paid",args,state) as {review:Record<string,string>;bind:Record<string,string>};
  assert.equal(review.buyerPayoutSats,maker==="buyer"?"104500":"104000");
  assert.equal(review.feeSats,maker==="buyer"?"500":"1000");
  assert.match(review.effect,/stays in escrow until release/);
  assert.match(review.authorization,/seller.*arbitrator.*Ark provider.*after escrow renewal without you signing again.*Amounts and destinations stay fixed/);
  assert.match(review.check,/after actually sending the fiat payment/);
  assert.doesNotMatch(JSON.stringify(review),/signedArkTx|signature|command_id|details|recovery|checkpointTxs/);
  await renewEscrowFixture(f);
  await assert.rejects(market("trade.paid",{...args,...bind,confirm:"true"},state),/changed/);
  assert.equal(action.mock.callCount(),0);
});

test("release displays exact outputs and rejects stale approvals before reaching the signer",async t=>{
  const f=await paidTradeFixture();
  t.after(()=>f.close());
  await signDirectFixture(f);
  const {trade}=f;
  const state=tradeSession(t,trade,f.sellerMember.actor);
  const action=t.mock.method(wallet,"tradeAction",async (request:Parameters<typeof wallet.tradeAction>[0])=>{
    assert.equal(request.action,"release");
    return {trade};
  });
  const args={id:trade.id};
  const result=await market("trade.release",args,state) as {review:{outputs:{sats:string}[]};bind:Record<string,string>};
  assert.deepEqual(result.review.outputs.map(o=>o.sats),["104500","4000","1500"]);
  assert.doesNotMatch(JSON.stringify(result),/signedArkTx|signature|command_id|details|recovery|checkpointTxs/);
  const confirm={...args,...result.bind,confirm:"true"};
  await assert.rejects(market("trade.release",confirm,()=>({...state(),sessionActor:"new-session"})),/changed/);
  const revision=trade.revision;
  trade.revision=String(Number(revision)+1);
  await assert.rejects(market("trade.release",confirm,state),/changed/);
  trade.revision=revision;
  const original=trade.details;
  trade.details=JSON.stringify({...f.data,escrowExpiresAt:100});
  await assert.rejects(market("trade.release",confirm,state),/changed/);
  assert.equal(action.mock.callCount(),0);
  trade.details=original;
  await market("trade.release",confirm,state);
  assert.equal(action.mock.callCount(),1);
});

test("a dispute freezes trader chat, scopes private replies and requires a fresh ruling review",async t=>{
  const f=await disputeCryptoFixture();
  t.after(()=>f.close());
  const {data,trade}=f;
  const {allocation,approvers,ruling}=data;
  delete data.rulingConsents;delete data.rulingSelection;delete data.executor;
  delete data.allocation;delete data.approvers;delete data.ruling;
  await signDirectFixture(f);
  const state=tradeSession(t,trade,f.buyerMember.actor);
  t.mock.method(wallet,"tradeChat",async (_trade:unknown,after?:string)=>{
    assert.equal(after,undefined);
    return {messages:[]};
  });
  const sent=t.mock.method(wallet,"caseChat",async()=>({closed:false,messages:[]}));
  const run=(op:string,args={})=>market(op,{id:trade.id,...args},state);
  assert.deepEqual(await run("trade.chat",{after:"ignored"}),{id:trade.id,frozen:true,cursor:undefined,messages:[],actions:[]});
  const {bind}=await run("trade.reply",{text:"For the arbiter"}) as {bind:Record<string,string>};
  const statement=await run("trade.evidence",{text:"Evidence"}) as {review:{shareChat:string}};
  assert.equal(statement.review.shareChat,"none");
  assert.equal(sent.mock.callCount(),0);
  Object.assign(data,{allocation,approvers,ruling});
  trade.details=JSON.stringify(data);
  await assert.rejects(run("trade.reply",{text:"For the arbiter",...bind,confirm:"true"}),/unavailable/);
  assert.equal(sent.mock.callCount(),0);
  const payment=await run("trade.accept-ruling") as {review:{outputs:{label:string;sats:string}[]}};
  assert.equal(payment.review.outputs[0].label,"To buyer");
  assert.equal(payment.review.outputs[0].sats,"110000");
});

test("a lost resume reply remains reviewable on a newer listing without scanning the wallet",async t=>{
  const f=await tradeCryptoFixture("seller",undefined,undefined,undefined,false);
  t.after(()=>f.close());
  await signDirectFixture(f);
  const {trade,data}=f;
  delete trade.taker;
  for(const key of ["matchProof","taker","acceptedRate","takerConsent","fundingDeadline","matchedAt","paymentReadyAt","deadline","timingProof"] as const)
    delete data[key];
  data.locks=data.locks.filter(lock=>lock.role==="maker_bond");
  data.publicUntil=Math.floor(Date.now()/1000)+3600;
  trade.state="listed";
  trade.details=JSON.stringify(data);
  const state=tradeSession(t,trade);
  const run=(op:string,args={})=>market(op,{id:trade.id,...args},state);
  const saved={id:trade.id,action:"resume" as const,revision:"3"};
  let pendingAvailability=[saved];
  t.mock.method(wallet,"tradeIDs",async()=>assert.fail("direct reads must use the trade and actor index"));
  t.mock.method(wallet,"tradeIdentity",async (id:string,maker:string)=>{
    assert.equal(id,trade.id);
    assert.equal(maker,trade.maker);
    return {actor:trade.maker,pendingAvailability};
  });
  const action=t.mock.method(wallet,"tradeAction",async (request:Parameters<typeof wallet.tradeAction>[0])=>{
    if(request.action==="pause")return {pendingAvailability:[saved]};
    assert.equal(request.action,"resume");
    assert.equal(request.retryRevision,saved.revision);
    pendingAvailability=[];
    return {trade:{...trade,revision:"4"}};
  });
  const shown=await run("trade.show") as ReturnType<typeof room>;
  assert.deepEqual(shown.actions,["offer.resume","trade.sync"]);
  assert.match(shown.next!,/saved result/);
  for(const op of ["offer.pause","offer.withdraw"])await assert.rejects(run(op),/unavailable/);
  const {review,bind}=await run("offer.resume") as {review:{effect:string};bind:Record<string,string>};
  assert.match(review.effect,/saved resume command from revision 3/);
  const confirm={...bind,confirm:"true"};
  pendingAvailability=[{...saved,revision:"4"}];
  await assert.rejects(run("offer.resume",confirm),/changed/);
  pendingAvailability=[];
  await assert.rejects(run("offer.resume",confirm),/unavailable/);
  assert.equal(action.mock.callCount(),0);
  pendingAvailability=[saved];
  const result=await run("offer.resume",confirm) as ReturnType<typeof room>;
  assert.equal(result.revision,trade.revision);
  assert.deepEqual(result.actions,["offer.pause","offer.withdraw","trade.sync"]);
  assert.equal(action.mock.callCount(),1);

  // A different pending command can be discovered under the worker's offer lock.
  const fresh=await run("offer.pause") as {bind:Record<string,string>};
  await assert.rejects(run("offer.pause",{...fresh.bind,confirm:"true"}),/saved result with offer resume/);
});
