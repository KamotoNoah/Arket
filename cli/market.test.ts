import assert from "node:assert/strict";
import {test,type TestContext} from "node:test";
import {setImmediate} from "node:timers/promises";
import {labOfferPolicy} from "../web/src/dev/offer-policy";
import {labCommand,labFixture,labRate,LAB_TIME,type SceneID} from "../web/src/dev/trade-scenes";
import {CHAIN} from "../web/src/deployment";
import {hex,type Trade} from "../web/src/protocol";
import {sellerPairingConsent,sellerPairingFixture} from "../web/test/seller-pairing-fixture";
import {financialPSBT} from "../web/src/wallet/psbt";
import {disputeCryptoFixture,paidTradeFixture,paymentCommandFixture,renewEscrowFixture,signDirectFixture,tradeCryptoFixture} from "../web/test/trade-fixture";
import {readTradeDetails,sellerBacking} from "../web/src/trade/lifecycle";
import {DEFAULT_ECONOMICS,type TradeEconomics} from "../web/src/trade/terms";
import {wallet} from "../web/src/wallet/client";
import type {ChatResult,WalletState} from "../web/src/wallet/types";
import {market,participantPage} from "./market";
import {draftTerms,policyView,room,takeRecoveries} from "./market-view";

test("a known Bitcoin conflict warns a buyer without hiding the payment report",()=>{
  const {trade,actor}=labFixture({scene:"funded",viewer:"buyer",maker:"seller"});
  const key=sellerBacking(trade,readTradeDetails(trade))!.key;
  const view=room(trade,actor,LAB_TIME,undefined,{[trade.id]:key});
  assert.match(view.next!,/Don’t pay/);
  assert.ok(view.actions.includes("trade.paid"));
});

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

for(const maker of ["buyer","seller"] as const){
  test(`seller can queue before payment readiness with a ${maker} maker, except during cancellation`,()=>{
    for(const scene of ["matched","seller-funded","funded","payment_sent"] as const){
      const {trade,actor:seller}=labFixture({scene,maker,viewer:"seller"});
      const buyer=maker==="buyer"?trade.maker:trade.taker!;
      const terms=readTradeDetails(trade);
      const cancelling:Trade={...trade,state:"cancelling",details:JSON.stringify({...terms,
        cancellation:labCommand("cancel",buyer,{previousState:trade.state}),cancellationState:trade.state})};
      for(const current of [trade,cancelling]){
        const context=`${scene} → ${current.state}`;
        const sellerActions=room(current,seller,LAB_TIME).actions;
        assert.ok(sellerActions.includes("trade.chat"),context);
        assert.equal(sellerActions.includes("trade.message"),current.state==="matched"||trade.state!=="matched",context);
        assert.ok(room(current,buyer,LAB_TIME).actions.includes("trade.message"),context);
        if(terms.deadline){
          const expired=room(current,seller,terms.deadline*1000).actions;
          assert.ok(expired.includes("trade.chat"),context);
          assert.ok(!expired.includes("trade.message"),context);
        }
      }
    }
  });

  for(const [timing,chatSeconds] of [["shorter",14400],["default",undefined],["longer",172800]] as const)
  test(`payment guidance respects the ${timing} chat window with a ${maker} maker`,()=>{
    const {trade,actor:seller}=labFixture({scene:"funded",maker,viewer:"seller"});
    const buyer=maker==="buyer"?trade.maker:trade.taker!;
    const terms=readTradeDetails(trade);
    terms.paymentOptions[0].chatSeconds=chatSeconds;
    trade.details=JSON.stringify(terms);
    const paymentEnd=terms.deadline!*1000;
    const chatEnd=chatSeconds?(terms.paymentReadyAt!+chatSeconds)*1000:paymentEnd;
    const instructions=/\b(?:share|send|give)\b.*\b(?:instructions|details)\b/i;
    const afterBoth=Math.max(paymentEnd,chatEnd)+1;
    for(const at of new Set([chatEnd-1,chatEnd,paymentEnd-1,paymentEnd,afterBoth])){
      const view=room(trade,seller,at);
      assert.ok(view.actions.includes("trade.chat"));
      assert.equal(view.actions.includes("trade.message"),at<chatEnd);
      if(at<chatEnd&&at<paymentEnd)assert.match(view.next??"",instructions);
      else assert.doesNotMatch(view.next??"",instructions);
      assert.ok(!view.actions.includes("trade.release"));
      const report=room(trade,buyer,at);
      assert.ok(report.actions.includes("trade.paid"));
      assert.equal(report.actions.includes("trade.message"),at<chatEnd);
      if(at>=paymentEnd){
        assert.match(view.next??"",/payment window.*(?:end|expir|clos)/i);
        assert.match(report.next??"",/already sent/i);
      }
    }
    trade.state="payment_sent";
    trade.details=JSON.stringify({...terms,paymentReport:labCommand("paid",buyer)});
    const after=room(trade,seller,afterBoth);
    assert.ok(after.actions.includes("trade.release"));
    assert.ok(!after.actions.includes("trade.message"));
    assert.ok(!room(trade,buyer,afterBoth).actions.includes("trade.paid"));
  });

  test(`pending funding takes precedence over a missed deadline with a ${maker} maker`,()=>{
    const {trade}=labFixture({scene:"maker-absent",maker,viewer:maker});
    const terms=readTradeDetails(trade);
    assert.ok(room(trade,trade.taker!,LAB_TIME).actions.includes("trade.close-funding"));
    terms.funding={[trade.maker]:{operation:"saved",locks:[]}};
    trade.details=JSON.stringify(terms);
    for(const actor of [trade.maker,trade.taker!]){
      const view=room(trade,actor,LAB_TIME);
      assert.ok(view.actions.includes("trade.sync"));
      assert.ok(!view.actions.some(action=>["trade.lock","trade.cancel-early","trade.close-funding"].includes(action)));
      assert.match(view.next??"",/pending|saved|reconcil/i);
    }
  });
}

test("escrow updates keep late reports, release and cancellation guidance consistent with actions",()=>{
  function updating(scene:SceneID,viewer:"buyer"|"seller"){
    const {trade,actor}=labFixture({scene,maker:"seller",viewer});
    trade.details=JSON.stringify({...readTradeDetails(trade),operator:CHAIN.retiredSigners[0].slice(2)});
    return room(trade,actor,LAB_TIME);
  }
  const elapsed=updating("expired","buyer");
  assert.match(elapsed.next!,/already sent/);
  assert.doesNotMatch(elapsed.next!,/before paying/);
  assert.ok(elapsed.actions.includes("trade.paid"));
  const buyer=updating("payment_sent","buyer");
  assert.match(buyer.next!,/Do not pay again/);
  assert.ok(!buyer.actions.includes("trade.paid"));
  const seller=updating("payment_sent","seller");
  assert.match(seller.next!,/Escrow is updating/);
  assert.ok(!seller.actions.includes("trade.release"));
  const partner=updating("cancel-received","buyer");
  assert.match(partner.next!,/decline/);
  assert.ok(partner.actions.includes("trade.decline"));
  assert.ok(!partner.actions.includes("trade.refund"));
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

test("active trades page through saved memberships even when earlier grants expose later rows",async t=>{
  const ids=Array.from({length:120},(_,i)=>String(i).padStart(3,"0"));
  const authorized:string[]=[];
  t.mock.method(wallet,"snapshot",()=>({sessionActor:"session"}));
  t.mock.method(wallet,"tradeIDs",async()=>({tradeIDs:ids,pendingTradeIDs:["043"]}));
  t.mock.method(wallet,"authorizeTrade",async (id:string)=>{authorized.push(id);return "actor";});
  t.mock.method(wallet,"service",async (_op:string,{after,through}:{after?:string;through?:string})=>{
    assert.equal(through,undefined);
    // A retained session grant for 110 crosses the first membership window.
    // In the second, the coordinator's byte limit stops the page early.
    const next=after==="049"?"055":after?"":"110";
    const trades=["055","110"].filter(id=>(!after||id>after)&&(!next||id<=next)).map(id=>({id}));
    return {status:200,payload:JSON.stringify({trades,next:next||undefined})};
  });
  let cursor:string|undefined;
  for(const [end,expected,count] of [["049",[],50],["055",["055"],50],["105",[],50],[undefined,["110"],14]] as const){
    const page=await participantPage(cursor?{after:cursor}:{},"session");
    assert.equal(authorized.length,count);
    if(!cursor)assert.equal(authorized[0],"043");
    authorized.length=0;
    assert.deepEqual(page.trades.map(t=>t.id),expected);
    assert.equal(page.next,end);
    cursor=page.next;
  }
});

test("activity rechecks pending commands and renewable withdrawals even with recent receipts",async t=>{
  const {trade}=labFixture({scene:"completed",viewer:"buyer",maker:"buyer"});
  const trades=[{...trade,id:"withdrawn",state:"withdrawn" as const},{...trade,id:"pending"},trade];
  const granted:string[]=[];
  t.mock.method(wallet,"snapshot",()=>({sessionActor:"session"}));
  t.mock.method(wallet,"tradeIDs",async()=>({tradeIDs:trades.map(t=>t.id),pendingTradeIDs:["pending"]}));
  t.mock.method(wallet,"authorizeTrade",async (id:string)=>{granted.push(id);return trade.maker;});
  t.mock.method(wallet,"service",async()=>({status:200,payload:JSON.stringify({trades:[]})}));
  await participantPage({},"session",Promise.resolve({trades,cursor:"0"}));
  assert.deepEqual(granted,["pending","withdrawn"]);
});

function tradeSession(t:TestContext,trade:Trade,actor?:string){
  t.mock.method(wallet,"prepareMarketplace",async()=>{});
  t.mock.method(wallet,"service",async (op:string)=>{
    assert.ok(["authenticate","trade","listing","rates"].includes(op));
    return {status:200,payload:JSON.stringify(op==="authenticate"?{}:op==="rates"?readTradeDetails(trade).rate:trade)};
  });
  if(actor)t.mock.method(wallet,"tradeIdentity",async()=>({actor}));
  return ()=>({status:"unlocked" as const,connected:true,sessionActor:"test-session"});
}

test("unmatched takers see only their local return status, even without trade access",async t=>{
  const worker={stage:"private stage",error:"private error",depositID:"private operation",pending:true};
  const state:WalletState={status:"unlocked",sessionActor:"session",connected:false,tradeFeedback:{
    first:{...worker,id:"first",takeRecovery:"checking"},
    second:{...worker,id:"second",takeRecovery:"returning"},
    third:{...worker,id:"third",takeRecovery:"returned",pending:false},
    fourth:{...worker,id:"fourth",takeRecovery:"refused",pending:false},
    other:{...worker,id:"other"},
  }};
  const expected=[
    {id:"first",takeRecovery:"checking"},{id:"second",takeRecovery:"returning"},
    {id:"third",takeRecovery:"returned"},{id:"fourth",takeRecovery:"refused"},
  ];
  assert.deepEqual(takeRecoveries(state),expected);
  for(const hidden of [{status:"locked" as const},{sessionActor:undefined},{tradeFeedback:undefined}])
    assert.equal(takeRecoveries({...state,...hidden}),undefined);
  t.mock.method(wallet,"prepareMarketplace",async()=>{throw new Error("offline");});
  for(const result of expected)
    assert.deepEqual(await market("trade.show",{id:result.id},()=>state),result);
  await assert.rejects(market("trade.show",{id:"other"},()=>state),/offline/);
  await assert.rejects(market("trade.chat",{id:"second"},()=>state),/offline/);
});

test("a return discovered during startup does not request the winners' private trade",async t=>{
  const state:WalletState={status:"unlocked",sessionActor:"session",connected:true};
  const result={id:"lost",takeRecovery:"returning" as const};
  t.mock.method(wallet,"prepareMarketplace",async()=>{
    state.tradeFeedback={lost:{...result,pending:true,stage:"private stage"}};
  });
  t.mock.method(wallet,"service",async()=>assert.fail("Unexpected coordinator request"));
  assert.deepEqual(await market("trade.show",{id:"lost"},()=>state),result);
});

test("a confirmed sync follows only the same buyer, take and pairing across a missed update",async t=>{
  const f=await sellerPairingFixture();
  t.after(f.close);
  const {data,operation,pairingConsent}=f;
  const output=financialPSBT(f.released.signedArkTx).getOutput(0);
  const locks=[{role:"maker_bond",txid:operation,vout:0,value:Number(output.amount),script:hex(output.script!)},data.locks[1]];
  const paired={...data,pairingConsent,makerBondPaired:true,locks};
  const pending={...f.trade,event_seq:"21",revision:"6",details:JSON.stringify({...data,pairingConsent,outcome:"pairing"})};
  const latest={...pending,revision:"7",details:JSON.stringify(paired)};
  const trade={...pending};
  const state=tradeSession(t,trade,f.buyerMember.actor);
  let current=true,stops=0;
  t.mock.method(wallet,"snapshot",()=>current?state():{...state(),sessionActor:"different"});
  t.mock.timers.enable({apis:["setTimeout"]});
  t.mock.method(wallet,"watchMarket",(cursor:string)=>{
    assert.equal(cursor,"21");
    return ()=>{stops++;};
  });
  const calls:string[]=[];
  t.mock.method(wallet,"tradeAction",async({trade,action}:Parameters<typeof wallet.tradeAction>[0])=>{
    assert.equal(action,"sync");calls.push(trade.revision);
    return {trade};
  });
  async function run(next:Trade,changedSession=false){
    Object.assign(trade,pending);
    current=true;calls.length=0;
    const args={id:trade.id};
    const {bind}=await market("trade.sync",args,state) as {bind:Record<string,string>};
    assert.deepEqual(calls,[]);
    const result=market("trade.sync",{...args,...bind,confirm:"true"},state);
    await setImmediate();
    t.mock.timers.tick(9999);
    assert.deepEqual(calls,["6"]);
    current=!changedSession;
    Object.assign(trade,next);
    t.mock.timers.tick(1);
    return result;
  }
  await run(latest);
  assert.deepEqual(calls,["6","7"]);
  assert.equal(stops,1);
  for(const change of [
    {generation:crypto.randomUUID()},
    {takerConsent:undefined},
    {pairingConsent:sellerPairingConsent(f.trade,f.seller,operation)},
  ]){
    await assert.rejects(run({...latest,details:JSON.stringify({...paired,...change})}),/Trade changed/);
    assert.deepEqual(calls,["6"]);
  }
  await assert.rejects(run(latest,true),/Trade changed/);
  assert.deepEqual(calls,["6"]);
});

test("trade.message distinguishes refusal and delivery from pending 20 seconds after save",async t=>{
  const f=await paidTradeFixture();
  t.after(()=>f.close());
  await signDirectFixture(f);
  const id=f.trade.id,state=tradeSession(t,f.trade,f.buyerMember.actor);
  const send=async(text:string)=>{
    const args={id,text};
    const {bind}=await market("trade.message",args,state) as {bind:Record<string,string>};
    return market("trade.message",{...args,...bind,confirm:"true"},state);
  };
  let save!:()=>void;
  const delayed=new Promise<void>(resolve=>{save=resolve;});
  let notify:((event:ChatResult)=>void)|undefined;
  t.mock.method(wallet,"watchTradeChat",(listener:typeof notify)=>{
    notify=listener;
    return ()=>{notify=undefined;};
  });
  t.mock.method(wallet,"sendTradeChat",async(_:Trade,text:string)=>{
    const event={id:"signed-"+text,trade:id};
    if(text==="slow")await delayed;
    else if(text==="closed")notify!({...event,status:"refused",message:"Chat closed"});
    else if(text==="held")notify!({...event,status:"held"});
    else notify!({...event,status:"delivered"});
    return {id:event.id};
  });
  t.mock.timers.enable({apis:["setTimeout"]});
  await assert.rejects(send("closed"),/Chat closed/);
  assert.equal(notify,undefined);
  assert.deepEqual(await send("ok"),{id,messageID:"signed-ok",status:"sent",actions:["trade.chat"]});
  assert.deepEqual(await send("held"),{id,messageID:"signed-held",status:"pending",actions:["trade.chat"]});
  assert.equal(notify,undefined);
  const sending=send("slow");
  await setImmediate();
  t.mock.timers.tick(20_000);
  save();await setImmediate();
  t.mock.timers.tick(19_999);await setImmediate();
  assert.ok(notify,"the full delivery wait starts at the save reply");
  t.mock.timers.tick(1);
  assert.deepEqual(await sending,{id,messageID:"signed-slow",status:"pending",actions:["trade.chat"]});
  assert.equal(notify,undefined);
});

test("trade.chat shows outgoing receipts only and keeps pending messages out of the cursor",async t=>{
  const f=await paidTradeFixture();
  t.after(()=>f.close());
  await signDirectFixture(f);
  const actor=f.buyerMember.actor,state=tradeSession(t,f.trade,actor);
  const messages=["first","next","peer","waiting"].map(id=>({
    id,text:id,actor:id==="peer"?f.sellerMember.actor:actor,pending:id==="waiting",
  }));
  t.mock.method(wallet,"tradeChat",async()=>({messages,chatReads:{read:["first"],seen:[]}}));
  for(const readReceipts of [undefined,false]){
    const page=await market("trade.chat",{id:f.trade.id},()=>({...state(),readReceipts})) as {
      cursor:string;messages:{status?:string}[]};
    assert.equal(page.cursor,"peer");
    assert.deepEqual(page.messages.map(m=>m.status),[readReceipts===false?"sent":"read","sent",undefined,"pending"]);
  }
});

async function listedOffer(t:TestContext,maker:"buyer"|"seller",economics?:TradeEconomics,autoPairBuyer=false){
  const f=await tradeCryptoFixture(maker,undefined,undefined,undefined,false);
  t.after(()=>f.close());
  const {trade,data}=f;
  trade.economics=economics;
  if(autoPairBuyer)data.directFunding.autoPairBuyer=true;
  await signDirectFixture(f);
  delete trade.taker;
  for(const key of ["matchProof","taker","acceptedRate","takerConsent","fundingDeadline","matchedAt","paymentReadyAt","deadline","timingProof"] as const)
    delete data[key];
  data.locks=data.locks.filter(lock=>lock.role==="maker_bond");
  data.publicUntil=Math.floor(Date.now()/1000)+3600;
  trade.state="listed";
  trade.details=JSON.stringify(data);
  return f;
}

for(const [maker,availableSats] of [["seller","115330"],["seller","5000"],["buyer","5000"]] as const)
test(`publication binds the exact funding mode and limit for a ${maker} with ${availableSats} sats`,async t=>{
  const {trade,data}=await listedOffer(t,maker,undefined,maker==="buyer");
  trade.state="draft";
  data.locks=[];
  delete data.publicUntil;
  trade.details=JSON.stringify(data);
  const session=tradeSession(t,trade,trade.maker);
  const state=()=>({...session(),availableSats});
  const deferred=maker==="seller"&&availableSats==="5000";
  const action=t.mock.method(wallet,"tradeAction",async (command:Parameters<typeof wallet.tradeAction>[0])=>({trade:command.trade}));
  const automatic={id:trade.id},manualArgs={...automatic,automatic:"false"};
  const manual=await market("offer.publish",manualArgs,state) as {review:object;bind:Record<string,string>};
  assert.ok(!("autoPairLimitSats" in manual.review));
  assert.ok(!("automaticPairing" in manual.review));
  assert.ok(!("prepareAfterTopUp" in manual.review));
  const {review,bind}=await market("offer.publish",automatic,state) as {
    review:{lockSats:string;autoPairLimitSats?:string;automaticPairing?:boolean;prepareAfterTopUp?:boolean;requiredSats?:string;
      authorization:string;next:string;fallback:string;inputs:{sats:string}[];outputs:{sats:string}[]};bind:Record<string,string>};
  assert.equal(review.lockSats,"5000");
  assert.equal(review.prepareAfterTopUp,deferred?true:undefined);
  assert.equal(review.requiredSats,deferred?"115330":undefined);
  if(maker==="buyer"){
    assert.equal(review.automaticPairing,true);
    assert.equal(review.autoPairLimitSats,undefined);
    assert.deepEqual(review.inputs.map(i=>i.sats),["5000"]);
    assert.deepEqual(review.outputs.map(o=>o.sats),["5000"]);
    assert.match(review.authorization,/only your deposit.*offline/);
    assert.match(review.next,/trade sync.*deadline/);
  }else{
    assert.equal(review.autoPairLimitSats,"110000");
    assert.deepEqual(review.inputs.map(i=>i.sats),[deferred?"5000":"115330"]);
    assert.deepEqual(review.outputs.map(o=>o.sats),deferred?["5000"]:["5000","110330"]);
    assert.match(review.authorization,/offline.*Release stays manual/);
    assert.match(review.fallback,/Shared sats can fund one match/);
    if(deferred){
      assert.match(review.next,/110330 sats available.*unlocked.*prepare the sale once/);
      assert.match(review.fallback,/funds are not ready.*trade lock.*deadline/);
    }
    // Crossing the threshold changes the signed outputs even with the same limit.
    const changed=()=>({...state(),availableSats:deferred?"115330":"5000"});
    await assert.rejects(market("offer.publish",{...automatic,...bind,confirm:"true"},changed),/changed/);
  }
  await assert.rejects(market("offer.publish",{...automatic,...manual.bind,confirm:"true"},state),/changed/);
  await assert.rejects(market("offer.publish",{...manualArgs,...bind,confirm:"true"},state),/changed/);
  assert.equal(action.mock.callCount(),0);
  await market("offer.publish",{...automatic,...bind,confirm:"true"},state);
  assert.equal(action.mock.calls[0].arguments[0].autoPairLimitSats,maker==="buyer"?"0":"110000");
  assert.equal(action.mock.calls[0].arguments[0].deferSale,deferred?true:undefined);
  await market("offer.publish",{...manualArgs,...manual.bind,confirm:"true"},state);
  assert.equal(action.mock.calls.at(-1)!.arguments[0].autoPairLimitSats,undefined);
  assert.equal(action.mock.calls.at(-1)!.arguments[0].deferSale,undefined);
});

test("a listed automatic sale warns the maker about funding before a top-up is ready",()=>{
  const {trade,actor}=labFixture({scene:"listed",maker:"seller",viewer:"seller"});
  const d=readTradeDetails(trade);
  trade.details=JSON.stringify({...d,offlinePairing:{limitSats:"110000"}});
  const view=room(trade,actor,LAB_TIME);
  assert.equal(view.automaticFunding,"enabled");
  assert.match(view.next!,/unlocked after topping up.*trade lock.*deadline/);
  assert.ok(!view.actions.includes("trade.lock"));
});

test("an automatic sale over its limit retains manual funding and lets the seller queue a message",()=>{
  const {trade,actor}=labFixture({scene:"matched",maker:"seller",viewer:"seller"});
  const d=readTradeDetails(trade);
  const fallback=room({...trade,details:JSON.stringify({...d,offlinePairing:{limitSats:"110000"}})},actor,LAB_TIME);
  assert.match(fallback.next!,/sale is still unfunded.*trade lock/);
  assert.doesNotMatch(fallback.next!,/spent|exceeds/);
  assert.ok(fallback.actions.includes("trade.lock"));
  // Posted at 80,000 sats and taken at 100,000 sats after a price move.
  d.rate=labRate("USD",LAB_TIME-3600000,"125000");
  d.locks[0].value=4000;
  trade.details=JSON.stringify({...d,offlinePairing:{limitSats:"88000"}});
  const view=room({...trade,minimum_sats:"80000",maximum_sats:"80000",maker_bond_sats:"4000"},actor,LAB_TIME);
  assert.equal(view.autoPairLimitSats,"88000");
  assert.match(view.next!,/exceeds your automatic limit.*trade lock/);
  assert.ok(view.actions.includes("trade.lock"));
  assert.ok(view.actions.includes("trade.message"));
});

test("escrow inspection uses only wallet admission and withholds expired observations and messages",async t=>{
  const f=await paidTradeFixture();
  t.after(()=>f.close());
  await signDirectFixture(f);
  const state=tradeSession(t,f.trade,f.sellerMember.actor),args={id:f.trade.id};
  const at=Date.now();
  let expiresAt=Math.ceil(at/1000)+3600;
  t.mock.method(wallet,"tradeChat",async (_:Trade,after?:string,only?:boolean)=>{
    assert.equal(only,true);
    assert.equal(after,undefined);
    return {escrowCheck:{at,expiresAt},messages:[{text:"private"}]};
  });
  const read=()=>market("trade.escrow",args,state) as Promise<{outputs?:{outpoint:string}[];checkedAt?:number}>;
  const checked=await read();
  assert.equal(checked.checkedAt,at);
  assert.deepEqual(checked.outputs?.map(o=>o.outpoint),f.data.locks.map(l=>l.txid+":"+l.vout));
  assert.doesNotMatch(JSON.stringify(checked),/private|signature|checkpointTxs|script|publicKey/);
  expiresAt=1;
  assert.equal((await read()).outputs,undefined);
});

for(const op of ["offer.take","trade.lock"])test(`a seller's one-trade payment note is explicit and bound to ${op}`,async t=>{
  const f=op==="offer.take"?await listedOffer(t,"buyer"):await sellerPairingFixture();
  const {trade,data,sellerMember}=f;
  if(op==="offer.take")t.mock.method(Date,"now",()=>Date.parse(data.rate.as_of));
  else t.after(f.close);
  const state=tradeSession(t,trade,sellerMember.actor);
  const outcome={id:trade.id,takeRecovery:"returned" as const};
  if(op==="offer.take")t.mock.method(wallet,"snapshot",()=>({...state(),tradeFeedback:{
    [trade.id]:{...outcome,stage:"private stage",pending:false},
  }}));
  const action=t.mock.method(wallet,"tradeAction",async (request:Parameters<typeof wallet.tradeAction>[0])=>({trade:request.trade}));
  const args={id:trade.id,instructions:"Payment reference 123"};
  const {review,bind}=await market(op,args,state) as {review:Record<string,string>;bind:Record<string,string>};
  assert.equal(review.sendToBuyer,args.instructions);
  assert.match(review.delivery,/escrow is ready/);
  await assert.rejects(market(op,{...args,...bind,instructions:"different",confirm:"true"},state),/changed/);
  assert.equal(action.mock.callCount(),0);
  const result=await market(op,{...args,...bind,confirm:"true"},state);
  if(op==="offer.take")assert.deepEqual(result,outcome,"the returned contribution must not re-offer the stale listing");
  assert.deepEqual(action.mock.calls[0].arguments[0].paymentInstructions,{text:args.instructions,remember:false});
});

for(const maker of ["buyer","seller"] as const)test(`offer approval includes the signed deposit penalty and split, maker ${maker}`,async t=>{
  const economics={...DEFAULT_ECONOMICS,minSats:50000,slashBps:6525,slashPlatformBps:3750};
  const {trade,data,buyerMember,sellerMember}=await listedOffer(t,maker,economics);
  t.mock.method(Date,"now",()=>Date.parse(data.rate.as_of));
  const state=tradeSession(t,trade,(maker==="buyer"?sellerMember:buyerMember).actor);
  const action=t.mock.method(wallet,"tradeAction",async()=>assert.fail("Unexpected signing request"));
  const args={id:trade.id};
  const {review,bind}=await market("offer.take",args,state) as {review:Record<string,string>;bind:Record<string,string>};
  assert.equal(review.role,maker==="buyer"?"seller":"buyer");
  assert.match(review.depositTerms,/Deposit · 5%.*cancel early, the penalty is 65\.25% of your matched deposit.*other trader receives 62\.5%.*platform receives 37\.5%/);
  assert.doesNotMatch(review.depositTerms,/miss the funding deadline/);
  assert.match(review.automaticReturn,/full contribution automatically.*someone else accepts first.*maker cancels early.*funding deadline/);
  assert.doesNotMatch(JSON.stringify(review),/signature|command_id|details|recovery|checkpointTxs/);
  trade.economics={...economics,slashBps:8000};
  await assert.rejects(market("offer.take",{...args,...bind,confirm:"true"},state),/signed limits, fees or penalties/);
  assert.equal(action.mock.callCount(),0);
});

test("dispute approval discloses the renewal the trader signs now",async t=>{
  const f=await paidTradeFixture();
  t.after(()=>f.close());
  await signDirectFixture(f);
  t.mock.method(Date,"now",()=>f.data.fundingDeadline!*1000);
  const state=tradeSession(t,f.trade,f.buyerMember.actor);
  const {review}=await market("trade.dispute",{id:f.trade.id},state) as {review:Record<string,string>};
  assert.match(review.authorization,/Dispute request and one free renewal/);
  assert.match(review.effect,/funds stay locked/);
  assert.match(review.note,/amounts and signing rules unchanged/);
  assert.doesNotMatch(JSON.stringify(review),/publicKey|signature|command_id|details|recovery|checkpointTxs/);
});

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
  const {trade}=await listedOffer(t,"seller");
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
