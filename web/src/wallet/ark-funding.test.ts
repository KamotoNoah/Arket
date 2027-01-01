import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {InMemoryBatchRegistrationRepository,DefaultContractHandler,DefaultVtxo,DelegateContractHandler,DelegateVtxo,ExecutorContractHandler,Transaction,buildOffchainTx,identityDescriptor,type Wallet} from "@arkade-os/sdk";
import {offchainFixture,fixtureStanding} from "../../test/offchain-fixture";
import {sellerPairingFixture} from "../../test/seller-pairing-fixture";
import {takeFundingFixture} from "../../test/trade-fixture";
import {labFixture} from "../dev/trade-scenes";
import {TradeValidationError,hex} from "../protocol";
import {ESCROW_RESERVE} from "../trade/payment-timing";
import {details,fundingTarget,settlementPlan} from "../trade/model";
import {labOfferPolicy} from "../dev/offer-policy";
import {walletNetwork,PinnedArkProvider} from "./ark";
import {classifyCommandError} from "./command-admission";
import {escrowContract} from "./contracts";
import {FinancialJournal, finalizationObserved, journaledOffchainProvider, validateFunding} from "./financial";
import {psbtString,financialPSBT,parseSubmit,verifySubmissionResponse} from "./psbt";
import {FinancialPending,PublishRefusal,ProviderConfirmationRequired,RenewalPaused,TradeFundsUnavailable,WalletRefusal} from "./types";

walletNetwork.offerPolicy={...labOfferPolicy,paymentWindows:[]};

const surfaces=(expected:string)=>(error:unknown)=>{
  const reply=classifyCommandError("trade",error,{status:"unlocked",connected:true});
  assert.equal(reply.error,expected);
  assert.equal(reply.pending,undefined);
  return true;
};

test("dispatch explains each local guard before any writer can send",async()=>{
  let journal:FinancialJournal|undefined;
  const provider=new PinnedArkProvider(walletNetwork,()=>journal,"fixture",{tradeWriter:()=>undefined} as never);
  provider.wallet={} as Wallet;
  const finalize=()=>provider.finalizeTx("operation",[]);
  Object.assign(provider,{preparation:{kind:"loading"}});
  await assert.rejects(finalize(),surfaces("Trade finalization needs the current funding approval."));
  Object.assign(provider,{preparation:{kind:"funding"}});
  await assert.rejects(finalize(),surfaces("The trade journal is unavailable."));
  const operations=new Map();
  journal={operations} as FinancialJournal;
  await assert.rejects(finalize(),surfaces("The exact saved trade submission is required before dispatch."));
  operations.set("operation",{stages:new Map([["submit",{stage:"submit",funding:{snapshot:{}}}]])});
  await assert.rejects(finalize(),surfaces("This trade's device authority is unavailable."));
});

test("seller lock explains the missing bond, missing observation and mismatched sale reserve",async()=>{
  const {trade}=labFixture({scene:"buyer-funded",maker:"seller",viewer:"seller"},Date.now());
  const terms=details(trade),bond=terms.locks.find(l=>l.role==="maker_bond")!;
  const journal={operations:new Map()} as FinancialJournal;
  const provider=new PinnedArkProvider(walletNetwork,()=>journal,"fixture",{tradeWriter:()=>assert.fail("unexpected dispatch")} as never);
  provider.wallet={isTransactionBusy:()=>false} as Wallet;
  const plan={trade,details:terms,outcome:"pairing",locks:[bond]};
  const lock=()=>provider.pairSale({actor:trade.maker} as never,plan as never,{} as never,{automaticSale:true,authorize:async()=>[]});
  plan.locks=[];
  await assert.rejects(lock(),surfaces("The sale needs the original maker deposit."));
  plan.locks=[bond];
  const admission:typeof terms.locks=[];
  // Isolate the post-selection checks without signing or releasing funds.
  Object.assign(provider,{selectTradeCoins:async()=>({admission,coins:[]})});
  await assert.rejects(lock(),surfaces("The seller’s deposit is missing from the escrow observation."));
  admission.push(bond);
  await assert.rejects(lock(),surfaces("The selected inputs differ from the approved sale reserve."));
});

test("resuming requires a connected wallet and the saved submission",async()=>{
  const journal={operations:new Map(),phase:async()=>({})} as unknown as FinancialJournal;
  const provider=new PinnedArkProvider(walletNetwork,()=>journal,"fixture");
  await assert.rejects(provider.resume("operation"),surfaces("Reconnect the wallet before resuming the trade."));
  provider.wallet={} as Wallet;
  await assert.rejects(provider.resume("operation"),surfaces("Recover the exact submission before resuming."));
});

test("a co-signed pairing is recorded for observation without a writer or a local dispatch",async t=>{
  const f=await sellerPairingFixture();
  t.after(()=>f.close());
  const journal=new FinancialJournal(f.seller.accountID,f.seller.recovery);
  const provider=new PinnedArkProvider(walletNetwork,()=>journal,f.seller.accountID);
  provider.wallet={identity:f.seller.bitcoin} as unknown as Wallet;
  const plan=settlementPlan(f.trade,{outcome:"pairing",pairingConsent:f.pairingConsent});
  await assert.rejects(provider.recordPairing(f.sellerMember,plan,f.payout));
  assert.equal(journal.operations.size,0);
  await provider.recordPairing(f.sellerMember,plan,f.released);
  const phase=await journal.phase(f.operation,"submit");
  assert.ok(phase.value?.stage==="submit"&&phase.value.payment);
  assert.equal(phase.record?.dispatch,undefined);
  assert.equal(journal.operations.get(f.operation)?.status,"uncertain");
  await assert.rejects(provider.resume(f.operation),FinancialPending);
  assert.equal(await journal.saved(f.operation,"finalize"),undefined);
});

test("a local dispatch failure preserves whether a reservation may have reached the coordinator",async()=>{
  const {trade:sample,actor}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"},Date.now());
  const trade={...sample,id:crypto.randomUUID(),details:JSON.stringify({...details(sample),generation:crypto.randomUUID()})};
  const journal={operations:new Map()} as FinancialJournal;
  const provider=new PinnedArkProvider(walletNetwork,()=>journal,"fixture",{
    current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
  } as never);
  const message="This trade's device authority is unavailable.";
  for(const phase of ["before","during","after"]){
    provider.wallet={
      isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
      getOperatorInfo:async()=>({vtxoMinAmount:330n}),
      getSpendableVtxos:async()=>[{value:150000,expiresAt:new Date(Date.now()+30*86400000)}],
      send:async()=>{
        const active=provider["preparation"];
        assert.ok(active?.kind==="funding"&&active.execution.funding);
        if(phase!=="before")await active.execution.funding("operation",{} as never);
        throw new TradeValidationError(message);
      },
    } as unknown as Wallet;
    await assert.rejects(provider.fundTrade({id:trade.id,actor} as never,trade,async()=>fixtureStanding(trade.id,actor),{
      authorize:async()=>{},
      funding:async()=>{if(phase==="during")throw new TradeValidationError(message);},
    }),error=>{
      const reply=classifyCommandError("trade",error,{status:"unlocked",connected:true});
      assert.equal(reply.error,phase==="before"?message:message+" Check the saved contribution before continuing.");
      assert.equal(reply.pending,phase==="before"?undefined:"effect");
      assert.ok(phase==="before"?error instanceof WalletRefusal:error instanceof FinancialPending);
      return true;
    });
  }
});

for(const action of ["publish","take"] as const)
for(const type of ["default","delegate","executor"] as const)test(`${action} journals baseline ${type} change without stored signing metadata`,async()=>{
  const sdk=await offchainFixture(undefined,false,true),input=sdk.script as DelegateVtxo.Script;
  const {trade:sample,actor}=labFixture(action==="publish"?{scene:"draft",maker:"buyer",viewer:"buyer"}:
    {scene:"buyer-funded",maker:"seller",viewer:"buyer"},Date.now());
  const terms=details(sample);
  const trade={...sample,state:action==="take"?"listed" as const:"draft" as const,id:crypto.randomUUID(),details:JSON.stringify({...terms,generation:crypto.randomUUID(),
    operator:hex(sdk.operatorKey),
    publicUntil:Math.floor(Date.now()/1000)+86400,draftExpiresAt:Math.floor(Date.now()/1000)+1800,
    ...(action==="take"?{locks:terms.locks.filter(lock=>lock.role==="maker_bond")}:{})})};
  const target=fundingTarget(trade,actor);
  const changeIndex=1;
  const baseline=await identityDescriptor(sdk.identity);
  const stop=new WalletRefusal("Fixture stopped at the journal before disclosure.");
  let writes=0;
  const journal={operations:new Map(),reservations:{inputs:[]},prepareFunding:async(request:Parameters<typeof validateFunding>[0],funding:Parameters<typeof validateFunding>[1])=>{
    writes++;
    validateFunding(request,funding);
    assert.equal(funding.snapshot.state,action==="publish"?"draft":"listed");
    const change=hex(financialPSBT(request.signedArkTx).getOutput(changeIndex).script!);
    assert.equal(funding.contracts[change].type,type);
    assert.equal(funding.contracts[change].descriptor,baseline);
    assert.equal(Object.keys(funding.contracts).length,change===hex(input.pkScript)?1:2);
    throw stop;
  }} as unknown as FinancialJournal;
  const provider=new PinnedArkProvider(walletNetwork,()=>journal,"fixture",{
    current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
  } as never);
  const otherKey=await sdk.operatorIdentity.xOnlyPublicKey();
  const operatorPubKey=await sdk.operatorIdentity.compressedPublicKey();
  const batchCosignerPubKey=Uint8Array.from([2,...input.options.delegatePubKey]);
  const scripts=[input.options.pubKey,otherKey].map(pubKey=>{
    if(type==="executor"){
      const params=ExecutorContractHandler.serializeParams({template:"renewal",owner:Uint8Array.from([2,...pubKey]),
        exitDelay:4194308,renewalWindow:1800,maxFee:1000,operatorPubKey,batchCosignerPubKey});
      return {params,script:ExecutorContractHandler.createScript(params)};
    }
    const options={...input.options,pubKey};
    return type==="delegate"
      ? {script:new DelegateVtxo.Script(options),params:DelegateContractHandler.serializeParams(options)}
      : {script:new DefaultVtxo.Script(options),params:DefaultContractHandler.serializeParams(options)};
  });
  const rows=[{type:"delegate",script:hex(input.pkScript),params:DelegateContractHandler.serializeParams(input.options),
    address:input.address("tark",sdk.operatorKey).encode()},...scripts.map(({script,params})=>({
    type,script:hex(script.pkScript),params,address:script.address("tark",sdk.operatorKey).encode(),
  }))];
  for(const [index,{script:change}] of scripts.entries()){
    const built=buildOffchainTx(sdk.inputs,[
      {script:escrowContract(target.binding).pkScript,amount:BigInt(target.value)},
      {script:change.pkScript,amount:BigInt(sdk.inputs[0].value-target.value)},
    ],sdk.serverUnrollScript);
    const tx=psbtString(await sdk.identity.sign(built.arkTx));
    const primary=type==="executor"?input:change;
    provider.wallet={
      intentRepository:provider.exclusions.share(new InMemoryBatchRegistrationRepository()),
      identity:sdk.identity,network:{hrp:"tark"},offchainTapscript:primary,operatorPubkey:sdk.operatorKey,
      defaultContractScript:hex(primary.pkScript),
      isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
      contractRepository:{getContractsPage:async({script}: {script:string[]})=>({items:rows.filter(row=>script.includes(row.script))})},
      getOperatorInfo:async()=>({vtxoMinAmount:330n,vtxoMaxAmount:-1n}),
      getSpendableVtxos:async()=>[{value:sdk.inputs[0].value,expiresAt:new Date(Date.now()+7*86400000)}],
      send:({maxChangeFee,validUntil}:{maxChangeFee:number;validUntil?:number})=>{
        assert.equal(validUntil,action==="take"?Math.floor(Date.parse(terms.acceptedRate!.as_of)/1000)+14*60:undefined);
        assert.equal(maxChangeFee,0);
        return provider.submitTx(tx,built.checkpoints.map(psbtString));
      },
    } as unknown as Wallet;
    await assert.rejects(provider.fundTrade({id:trade.id,actor,generation:details(trade).generation} as never,trade,async()=>fixtureStanding(trade.id,actor),{authorize:async()=>{}}),
      index===0?error=>error===stop:/couldn’t verify where your change would return/);
  }
  assert.equal(writes,1);
});

test("submit and finalize reuse only this journal's exact funding verification",async t=>{
  const {request,funding,built}=await takeFundingFixture();
  const key=crypto.getRandomValues(new Uint8Array(32)),account=crypto.randomUUID(),id=built.arkTx.id;
  const journal=new FinancialJournal(account,key);
  await journal.prepareFunding(request,funding);
  const saved=await journal.saved(id,"submit");
  assert.ok(saved?.stage==="submit"&&saved.funding);
  const expected=fundingTarget(funding.snapshot,funding.member.actor).binding;
  const decode=t.mock.method(Transaction,"fromPSBT");
  const first=journal.fundingBinding(id,saved.request,saved.funding);
  first.keys.operator="";
  assert.deepEqual(journal.fundingBinding(id,request,funding),expected);
  assert.equal(decode.mock.callCount(),0);
  // Neither the transaction ID nor the account alone proves what was checked.
  const reopened=new FinancialJournal(account,key);
  assert.deepEqual(reopened.fundingBinding(id,saved.request,saved.funding),expected);
  assert.ok(decode.mock.callCount()>0);
  assert.throws(()=>journal.fundingBinding("other",request,funding),/approved contribution/);
  assert.throws(()=>journal.fundingBinding(id,{...request,checkpointTxs:[]},funding),/checkpoint set/);
  assert.throws(()=>journal.fundingBinding(id,{...request,signedArkTx:""},funding),/transaction encoding/);
  assert.throws(()=>journal.fundingBinding(id,request,{...funding,contracts:{}}),/input locators/);
  assert.throws(()=>journal.fundingBinding(id,request,{...funding,member:{...funding.member,generation:crypto.randomUUID()}}),/signed publication or take/);
  const extra={...funding,owned:undefined};
  assert.throws(()=>journal.fundingBinding(id,request,extra),/exact wallet contracts/);
});

test("observes and retries an 80-input contribution with the larger SDK-signed response", async()=>{
  const sdk=await takeFundingFixture({delegated:true});
  const funding=sdk.fundingFor(10_000);
  const target=fundingTarget(funding.snapshot,funding.member.actor);
  const inputs=Array.from({length:80},()=>({...sdk.inputs[0],
    txid:hex(crypto.getRandomValues(new Uint8Array(32))),value:1000}));
  const script=escrowContract(target.binding).pkScript;
  const built=buildOffchainTx(inputs,[{script,amount:BigInt(target.value)},
    {script:sdk.script.pkScript,amount:80000n-BigInt(target.value)}],sdk.serverUnrollScript);
  const request={signedArkTx:psbtString(await sdk.identity.sign(built.arkTx)),checkpointTxs:built.checkpoints.map(psbtString)};
  assert.ok(request.signedArkTx.length<60_000);
  const account=crypto.randomUUID(),key=crypto.getRandomValues(new Uint8Array(32));
  const journal=new FinancialJournal(account,key);
  await journal.prepareFunding(request,funding);
  const operator=hex(sdk.operatorKey);
  let observed=false;
  const observe:Parameters<typeof journaledOffchainProvider>[4]=(saved,response)=>finalizationObserved({
    getVtxos:async()=>({vtxos:observed ? [
      {txid:response.arkTxid,vout:0,value:target.value,script:hex(script)},
      {txid:response.arkTxid,vout:1,value:80000-target.value,script:hex(sdk.script.pkScript)},
    ] as Awaited<ReturnType<Wallet["indexerProvider"]["getVtxos"]>>["vtxos"]:[]}),
  },saved,response,operator);
  const transport=(owner:FinancialJournal)=>journaledOffchainProvider(sdk.transport,owner,async()=>{},
    async()=>assert.fail("The durable receipt should avoid provider reconciliation."),observe,sdk.transport);
  const response=await transport(journal).submitTx(request.signedArkTx,request.checkpointTxs);
  assert.ok(response.finalArkTx.length>60_000);
  verifySubmissionResponse(parseSubmit(request),response,operator);
  const finalCheckpoints=await Promise.all(response.signedCheckpointTxs.map(async cp=>psbtString(await sdk.identity.sign(financialPSBT(cp)))));
  const reopened=new FinancialJournal(account,key),retry=transport(reopened);
  assert.deepEqual(await retry.submitTx(request.signedArkTx,request.checkpointTxs),response);
  await assert.rejects(retry.finalizeTx(response.arkTxid,finalCheckpoints),ProviderConfirmationRequired);
  observed=true;
  const restored=new FinancialJournal(account,key);
  await transport(restored).finalizeTx(response.arkTxid,finalCheckpoints);
  assert.equal(restored.operations.get(response.arkTxid)?.status,"observed");
  assert.equal(sdk.calls.submit.length,1);
  assert.equal(sdk.calls.finalize.length,1);
});

for (const scenario of ["covered", "free renewal", "renewed too short", "missing expiry", "fee required", "funding expired"] as const) {
  test(`trade funding prepares only needed funds before dispatch · ${scenario}`, async t=>{
    const fixture=labFixture({scene:"buyer-funded",maker:"buyer",viewer:"seller"},Date.now());
    const actor=fixture.actor;
    const terms=details(fixture.trade),trade={...fixture.trade,state:"listed" as const,id:crypto.randomUUID(),details:JSON.stringify({...terms,locks:terms.locks.slice(0,1),generation:crypto.randomUUID()})};
    const now=Date.now(), stop=new WalletRefusal("Fixture stopped before provider dispatch.");
    if(scenario==="funding expired"){
      trade.details=JSON.stringify({...details(trade),publicUntil:Math.floor(now/1000)+60});
      t.mock.method(Date,"now",()=>now);
    }
    const fee=new RenewalPaused("fee","Renewal requires a fee.");
    const short={txid:"short",vout:0,value:150_000,expiresAt:new Date(now+3600_000)};
    const unrelated={...short,txid:"unrelated",value:1_000};
    const long={...short,txid:"fresh",expiresAt:new Date(now+30*86400_000)};
    let renewed=0,sends=0;
    const provider=new PinnedArkProvider(walletNetwork,()=>undefined,"fixture",{
      current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
    } as never);
    provider.wallet={
      isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
      getOperatorInfo:async()=>({vtxoMinAmount:330n}),
      getSpendableVtxos:async()=>{
        if(scenario==="missing expiry")return [{...short,expiresAt:undefined}];
        return [scenario==="covered"||(renewed && scenario!=="renewed too short")?long:short,unrelated];
      },
      send:async({selectedVtxos}:{selectedVtxos:{txid:string}[]})=>{
        sends++;
        assert.deepEqual(selectedVtxos.map(coin=>coin.txid),["fresh"]);
        throw stop;
      }
    } as unknown as Wallet;
    provider.maintenance={prepareTradeFunds:async(points:ReadonlySet<string>)=>{
      renewed++;
      assert.deepEqual([...points],["short:0"]);
      if(scenario==="fee required")throw fee;
      if(scenario==="funding expired")t.mock.method(Date,"now",()=>now+60_000);
    }} as unknown as NonNullable<typeof provider.maintenance>;
    await assert.rejects(provider.fundTrade({id:trade.id,actor} as never,trade,async()=>fixtureStanding(trade.id,actor),{authorize:async()=>{}}),
      error=>scenario==="missing expiry"?error instanceof TradeFundsUnavailable&&/verify when/.test(error.message):
        scenario==="renewed too short"?error instanceof TradeFundsUnavailable&&/need coverage through/.test(error.message):
        scenario==="funding expired"?error instanceof Error&&/window has ended/.test(error.message):scenario==="fee required"?error instanceof TradeFundsUnavailable&&/No fee was approved/.test(error.message):error===stop);
    assert.equal(renewed,["covered","missing expiry"].includes(scenario)?0:1);
    assert.equal(sends,["covered","free renewal"].includes(scenario)?1:0);
  });
}

for(const scenario of ["listing", "chat", "SWIFT", "balance", "wallet", "renewal unavailable", "pending"] as const){
  test(`publishing reports the verified next action · ${scenario}`,async t=>{
    const {trade:sample}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"});
    const now=Date.now(),day=86400,fundingWindow=7200;
    const pending=new FinancialPending("Waiting for wallet confirmation.");
    t.mock.method(Date,"now",()=>now);
    const swift=scenario==="SWIFT";
    if(scenario==="chat"){
      const original=walletNetwork.offerPolicy!.paymentWindows;
      walletNetwork.offerPolicy!.paymentWindows=[{method:"cash-deposit",class:"slow",min:48*3600,default:72*3600,ceil:168*3600}];
      t.after(()=>{walletNetwork.offerPolicy!.paymentWindows=original;});
    }
    const method=swift?"swift":"cash-deposit";
    const trade={...sample,trade_window:7*day,
      details:JSON.stringify({...details(sample),draftExpiresAt:Math.floor(now/1000)+1800,
        paymentMethod:method,paymentOptions:[{method,class:"slow",seconds:7*day}],swift:swift?{hours:168}:undefined,
        reserve:ESCROW_RESERVE,publicDuration:day,directFunding:{fundingWindow}})};
    const provider=new PinnedArkProvider(walletNetwork,()=>undefined,"fixture",{
      current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
    } as never);
    const paymentAndListing=scenario==="listing"?7*day+1319*60:7*day-3600;
    provider.wallet={
      isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
      getOperatorInfo:async()=>({vtxoMinAmount:330n}),
      getSpendableVtxos:async()=>{
        if(scenario==="wallet")throw new Error("Provider unavailable");
        return [{txid:"short",vout:0,value:scenario==="balance"?3000:150_000,
          expiresAt:new Date(now+(ESCROW_RESERVE+fundingWindow+paymentAndListing)*1000)}];
      },
      send:async()=>assert.fail("Escrow was dispatched without the required coverage"),
    } as unknown as Wallet;
    let renewals=0;
    provider.maintenance={prepareTradeFunds:async()=>{
      renewals++;
      if(scenario==="pending")throw pending;
      if(scenario==="renewal unavailable")throw new Error("provider-specific details");
      throw new RenewalPaused("fee","Renewal requires a fee.");
    }} as unknown as NonNullable<typeof provider.maintenance>;
    await assert.rejects(provider.fundTrade({id:trade.id,actor:trade.maker} as never,trade,async()=>fixtureStanding(trade.id,trade.maker),{authorize:async()=>{}}),error=>{
      if(scenario==="pending")return error===pending;
      assert.ok(error instanceof PublishRefusal);
      assert.deepEqual(error.issue,scenario==="balance"?{kind:"balance",shortfall:2000}:
        scenario==="wallet"||scenario==="renewal unavailable"?{kind:"wallet"}:scenario==="listing"?{kind:"timing",suggestion:{publicDuration:21*3600}}:
        scenario==="chat"?{kind:"timing",suggestion:{publicDuration:day,paymentOptions:[{method:"cash-deposit",class:"slow",seconds:143*3600}]}}:{kind:"timing"});
      return true;
    });
    assert.equal(renewals,scenario==="balance"||scenario==="wallet"?0:1);
  });
}

test("a take that ages during input renewal never reaches wallet.send",async()=>{
  const now=Date.now(),{trade,actor}=labFixture({scene:"buyer-funded",maker:"seller",viewer:"buyer"},now);
  const terms=details(trade);
  trade.state="listed";
  terms.locks=terms.locks.filter(l=>l.role==="maker_bond");
  terms.acceptedRate={...terms.rate,as_of:new Date(now-13*60000-59_000).toISOString()};
  trade.details=JSON.stringify(terms);
  const provider=new PinnedArkProvider(walletNetwork,()=>({operations:new Map()} as FinancialJournal),"fixture",{
    current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
  } as never);
  let renewed=false;
  provider.maintenance={prepareTradeFunds:async()=>{renewed=true;}} as unknown as NonNullable<typeof provider.maintenance>;
  provider.wallet={
    isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
    getOperatorInfo:async()=>({vtxoMinAmount:330n}),
    getSpendableVtxos:async()=>[{txid:"short",vout:0,value:5000,expiresAt:new Date(now+(renewed?10:1)*86400000)}],
    send:async()=>assert.fail("stale take reached the SDK"),
  } as unknown as Wallet;
  const clock=Date.now;
  try{
    Date.now=()=>now+(renewed?2000:0);
    await assert.rejects(provider.fundTrade({id:trade.id,actor} as never,trade,async()=>fixtureStanding(trade.id,actor),{authorize:async()=>{}}),/price needs updating/);
    assert.ok(renewed);
  }finally{Date.now=clock;}
});

test("publication keeps the full reserve after a late maker timeout",async()=>{
  const {contributionCoverage}=await import("./contribution-coverage");
  const now=1_800_000_000_000,{trade}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"},now);
  const terms=details(trade);
  terms.paymentOptions=terms.paymentOptions.map(option=>({...option,seconds:14400,chatSeconds:14400}));
  terms.latestMatchAt=now/1000+terms.publicDuration+86400;
  const end=terms.latestMatchAt+terms.directFunding.fundingWindow+terms.reserve;
  for(const invalid of [{latestMatchAt:0},{directFunding:{fundingWindow:5400}}]){
    assert.throws(()=>contributionCoverage({...terms,...invalid},14400,"publish",5000,labOfferPolicy),/signed funding deadline/);
  }
  const assess=contributionCoverage(terms,14400,"publish",5000,labOfferPolicy);
  const coin={txid:"maker",vout:0,value:5000,expiresAt:new Date(end*1000)};
  assert.deepEqual(assess([coin],now,true),{coins:[coin]});
  assert.deepEqual(assess([{...coin,expiresAt:new Date((end-1)*1000)}],now,true),
    {points:new Set(["maker:0"]),threshold:end-now/1000});
});

test("a shorter payment suggestion preserves the full custom name",async()=>{
  const {contributionCoverage}=await import("./contribution-coverage");
  const now=1_800_000_000_000,{trade}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"},now);
  const terms=details(trade),method="custom:Local Pay",hour=3600;
  terms.paymentMethod=method;
  terms.paymentOptions=[{method,class:"regular",seconds:48*hour}];
  terms.publicDuration=labOfferPolicy.offerLimits.minListing;
  terms.latestMatchAt=now/1000+terms.publicDuration+1800;
  const policy={...labOfferPolicy,paymentWindows:[
    {method:"custom",class:"regular" as const,min:24*hour,default:24*hour,ceil:48*hour},
  ]};
  const assess=contributionCoverage(terms,48*hour,"publish",5000,policy);
  const lifetime=terms.publicDuration+terms.directFunding.fundingWindow+terms.reserve+36*hour;
  const coin={txid:"maker",vout:0,value:5000,expiresAt:new Date(now+lifetime*1000)};
  assert.throws(()=>assess([coin],now,false),error=>{
    assert.ok(error instanceof PublishRefusal);
    assert.deepEqual(error.issue,{kind:"timing",suggestion:{publicDuration:terms.publicDuration,
      paymentOptions:[{method,class:"regular",seconds:36*hour}]}});
    return true;
  });
});

test("trade funding requires exact or returnable change from eligible inputs",async()=>{
  const {contributionCoverage}=await import("./contribution-coverage");
  const now=Date.now(),{trade}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"},now);
  const assess=contributionCoverage(details(trade),trade.trade_window!,"publish",5000,labOfferPolicy);
  const coin=(value:number,days:number)=>({txid:String(value),vout:0,value,expiresAt:new Date(now+days*86400000)});
  const consolidated=coin(5000,30);
  const fragments=Array.from({length:9},(_,i)=>({...coin(500,31),txid:String(i)}));
  assert.deepEqual(assess([...fragments,consolidated],now,false,330),{coins:[consolidated]});
  const single=coin(5500,25);
  assert.deepEqual(assess([...fragments,coin(600,31),single],now,false,330),{coins:[single]});
  assert.deepEqual(assess([single,consolidated],now,false,330),{coins:[consolidated]});
  const first=coin(5100,30),extra=coin(400,20),exact=coin(5000,10);
  const select=(coins:typeof first[],minimum=330)=>assess(coins,now,false,minimum);
  assert.deepEqual(select([first,extra]),{coins:[first,extra]});
  assert.deepEqual(select([first,exact]),{coins:[exact]});
  assert.deepEqual(select([first],1),{coins:[first]});
  const short=coin(400,1);
  assert.throws(()=>select([first,short]),/too little change/);
  const renewal=assess([first,short],now,true,330);
  assert.ok("points" in renewal);
  assert.deepEqual([...renewal.points],[`${short.txid}:0`]);
  assert.deepEqual(select([first,{...short,expiresAt:extra.expiresAt}]),{coins:[first,extra]});
  assert.throws(()=>assess([first],now,true,330),/too little change/);
});

test("a deposit prefers spendable change without adding a checkpoint for dust",async()=>{
  const {contributionCoverage}=await import("./contribution-coverage");
  const now=1_800_000_000_000,{trade}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"},now);
  const assess=contributionCoverage(details(trade),trade.trade_window!,"publish",1501,labOfferPolicy);
  const coin=(value:number,hours=167)=>({txid:String(value),vout:0,value,expiresAt:new Date(now+hours*3600000)});
  const usable=coin(3332,164),exact=coin(1501,155),short=coin(1501,132);
  for(const parked of [coin(1798),coin(1505)]){
    assert.deepEqual(assess([parked,usable,short],now,false,1),{coins:[usable]});
    assert.deepEqual(assess([parked,usable,exact],now,false,1),{coins:[exact]});
    assert.deepEqual(assess([parked,coin(900),short],now,true,1),{coins:[parked]});
  }
  const below=coin(1830),boundary=coin(1831,165);
  assert.deepEqual(assess([below,boundary],now,false,1),{coins:[boundary]});
  assert.deepEqual(assess([usable,boundary,below],now,false,1),{coins:[boundary]});
  assert.deepEqual(assess([below,boundary,usable],now,false,1,500),{coins:[usable]});
  assert.throws(()=>assess([boundary],now,false,500),/too little change/);
});

test("a seller reserves one input slot for its offer deposit during selection",async()=>{
  const {contributionCoverage}=await import("./contribution-coverage");
  const now=Date.now(),{trade}=labFixture({scene:"buyer-funded",maker:"seller",viewer:"seller"},now);
  const d=details(trade);
  for(const fundingDeadline of [undefined,d.fundingDeadline!+1])
    assert.throws(()=>contributionCoverage({...d,fundingDeadline},trade.trade_window!,"lock",100000,labOfferPolicy),/signed funding deadline/);
  const assess=contributionCoverage(d,trade.trade_window!,"lock",100000,labOfferPolicy);
  const coins=Array.from({length:100},(_,vout)=>({txid:"aa".repeat(32),vout,value:1000,expiresAt:new Date(now+30*86400000)}));
  assert.throws(()=>assess(coins,now,false,330),/too many wallet inputs/);
  coins[0].value=2000;
  assert.deepEqual(assess(coins,now,false,330),{coins:coins.slice(0,99)});
});
