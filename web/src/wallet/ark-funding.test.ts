import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {InMemoryIntentRepository,DefaultContractHandler,DefaultVtxo,DelegateContractHandler,DelegateVtxo,ExecutorContractHandler,buildOffchainTx,identityDescriptor,type Wallet} from "@arkade-os/sdk";
import {decodePSBT,encodePSBT,offchainFixture,takeStanding} from "../../test/offchain-fixture";
import {labFixture} from "../dev/trade-scenes";
import {hex} from "../protocol";
import {ESCROW_RESERVE} from "../trade/payment-timing";
import {details,fundingTargets} from "../trade/model";
import {walletNetwork,PinnedArkProvider} from "./ark";
import {escrowContract} from "./contracts";
import {FinancialJournal, finalizationObserved, journaledOffchainProvider, validateFunding} from "./financial";
import {verifySubmissionResponse} from "./psbt";
import {FinancialPending,PublishRefusal,ProviderConfirmationRequired,RenewalPaused,TradeFundsUnavailable,WalletRefusal} from "./types";

for(const action of ["publish","take"] as const)
for(const type of ["default","delegate","executor"] as const)test(`${action} journals baseline ${type} change without stored signing metadata`,async()=>{
  const sdk=await offchainFixture(undefined,false,true),input=sdk.script as DelegateVtxo.Script;
  const {trade:sample,actor}=labFixture(action==="publish"?{scene:"draft",maker:"buyer",viewer:"buyer"}:
    {scene:"buyer-funded",maker:"seller",viewer:"buyer"},Date.now());
  const terms=details(sample);
  const trade={...sample,state:action==="take"?"listed" as const:"draft" as const,id:crypto.randomUUID(),details:JSON.stringify({...terms,generation:crypto.randomUUID(),
    operator:hex(sdk.operatorKey),directFunding:{fundingWindow:5400},
    publicUntil:Math.floor(Date.now()/1000)+86400,draftExpiresAt:Math.floor(Date.now()/1000)+1800,
    ...(action==="take"?{locks:terms.locks.filter(lock=>lock.role==="maker_bond")}:{})})};
  const targets=fundingTargets(trade,actor).map((target,vout)=>({...target,vout}));
  const changeIndex=targets.length;
  const baseline=await identityDescriptor(sdk.identity);
  const stop=new WalletRefusal("Fixture stopped at the journal before disclosure.");
  let writes=0;
  const journal={operations:new Map(),reservations:{inputs:[]},phase:async()=>({}),prepareFunding:async(request:Parameters<typeof validateFunding>[0],funding:Parameters<typeof validateFunding>[1])=>{
    writes++;
    validateFunding(request,funding);
    assert.equal(funding.trade?.action,action);
    assert.deepEqual(funding.owned,[changeIndex]);
    assert.equal(funding.contracts?.[0]?.type,type);
    assert.equal(funding.contracts?.[0]?.descriptor,baseline);
    throw stop;
  }} as unknown as FinancialJournal;
  const provider=new PinnedArkProvider(walletNetwork.url,()=>journal,"fixture",{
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
      {script:escrowContract(targets[0].binding).pkScript,amount:BigInt(targets[0].value)},
      {script:change.pkScript,amount:BigInt(sdk.inputs[0].value-targets[0].value)},
    ],sdk.serverUnrollScript);
    const tx=encodePSBT(await sdk.identity.sign(built.arkTx));
    const primary=type==="executor"?input:change;
    provider.wallet={
      intentRepository:provider.exclusions.share(new InMemoryIntentRepository()),
      identity:sdk.identity,network:{hrp:"tark"},offchainTapscript:primary,operatorPubkey:sdk.operatorKey,
      defaultContractScript:hex(primary.pkScript),
      isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
      contractRepository:{getContractsPage:async({script}: {script:string[]})=>({items:rows.filter(row=>script.includes(row.script))})},
      getOperatorInfo:async()=>({vtxoMinAmount:330n,vtxoMaxAmount:-1n}),
      getSpendableVtxos:async()=>[{value:sdk.inputs[0].value,expiresAt:new Date(Date.now()+7*86400000)}],
      send:({maxChangeFee,validUntil}:{maxChangeFee:number;validUntil?:number})=>{
        assert.equal(validUntil,action==="take"?Math.floor(Date.parse(terms.acceptedRate!.as_of)/1000)+14*60:undefined);
        assert.equal(maxChangeFee,0);
        return provider.submitTx(tx,built.checkpoints.map(encodePSBT));
      },
    } as unknown as Wallet;
    await assert.rejects(provider.fundTrade({id:trade.id,actor,generation:details(trade).generation} as never,trade,targets,action,action==="take"?takeStanding(trade.id,actor):undefined),
      index===0?error=>error===stop:/couldn’t verify where your change would return/);
  }
  assert.equal(writes,1);
});

test("observes and retries an 80-input publication with the larger SDK-signed response", async()=>{
  const sdk=await offchainFixture(undefined,false,true);
  const {trade:sample,actor}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"});
  const trade={...sample,id:crypto.randomUUID(),details:JSON.stringify({...details(sample),generation:crypto.randomUUID(),operator:hex(sdk.operatorKey)})};
  const [target]=fundingTargets(trade,actor);
  const inputs=Array.from({length:80},()=>({...sdk.inputs[0],
    txid:hex(crypto.getRandomValues(new Uint8Array(32))),value:1000}));
  const script=escrowContract(target.binding).pkScript;
  const built=buildOffchainTx(inputs,[{script,amount:BigInt(target.value)},
    {script:sdk.script.pkScript,amount:80000n-BigInt(target.value)}],sdk.serverUnrollScript);
  const request={signedArkTx:encodePSBT(await sdk.identity.sign(built.arkTx)),checkpointTxs:built.checkpoints.map(encodePSBT)};
  assert.ok(request.signedArkTx.length<60_000);
  const account=crypto.randomUUID(),key=crypto.getRandomValues(new Uint8Array(32));
  const journal=new FinancialJournal(account,key,undefined);
  await journal.prepare(built.arkTx.id,{stage:"submit",request,protocol:"arket.market.v1"});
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
  verifySubmissionResponse(request,response,operator);
  const finalCheckpoints=await Promise.all(response.signedCheckpointTxs.map(async cp=>encodePSBT(await sdk.identity.sign(decodePSBT(cp)))));
  const reopened=new FinancialJournal(account,key,undefined),retry=transport(reopened);
  assert.deepEqual(await retry.submitTx(request.signedArkTx,request.checkpointTxs),response);
  await assert.rejects(retry.finalizeTx(response.arkTxid,finalCheckpoints),ProviderConfirmationRequired);
  observed=true;
  const restored=new FinancialJournal(account,key,undefined);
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
    const provider=new PinnedArkProvider(walletNetwork.url,()=>undefined,"fixture",{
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
    const targets=fundingTargets(trade,actor).map((target,vout)=>({...target,vout}));
    await assert.rejects(provider.fundTrade({id:trade.id,actor} as never,trade,targets,"take",takeStanding(trade.id,actor)),
      error=>scenario==="missing expiry"?error instanceof TradeFundsUnavailable&&/verify when/.test(error.message):
        scenario==="renewed too short"?error instanceof TradeFundsUnavailable&&/need coverage through/.test(error.message):
        scenario==="funding expired"?error instanceof Error&&/window has ended/.test(error.message):scenario==="fee required"?error instanceof TradeFundsUnavailable&&/No fee was approved/.test(error.message):error===stop);
    assert.equal(renewed,["covered","missing expiry"].includes(scenario)?0:1);
    assert.equal(sends,["covered","free renewal"].includes(scenario)?1:0);
  });
}

for(const scenario of ["listing", "chat", "SWIFT", "balance", "wallet", "renewal unavailable", "pending"] as const){
  test(`publishing reports the verified next action · ${scenario}`,async t=>{
    const {trade:sample}=labFixture({scene:"buyer-funded",maker:"buyer",viewer:"buyer"});
    const now=Date.now(),day=86400,fundingWindow=5400;
    const pending=new FinancialPending("Waiting for wallet confirmation.");
    t.mock.method(Date,"now",()=>now);
    const swift=scenario==="SWIFT";
    if(scenario==="chat"){
      const original=walletNetwork.paymentWindows;
      walletNetwork.paymentWindows=[{method:"cash",class:"slow",min:48*3600,default:72*3600,ceil:168*3600}];
      t.after(()=>{walletNetwork.paymentWindows=original;});
    }
    const trade={...sample,state:"draft" as const,trade_window:7*day,
      details:JSON.stringify({...details(sample),draftExpiresAt:Math.floor(now/1000)+1800,
        paymentMethods:[swift?"swift":"cash"],paymentOptions:[{method:swift?"swift":"cash",class:"slow",seconds:7*day}],swift:swift?{hours:168}:undefined,
        reserve:ESCROW_RESERVE,publicDuration:day,directFunding:{fundingWindow},locks:[]})};
    const provider=new PinnedArkProvider(walletNetwork.url,()=>undefined,"fixture",{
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
    const target={value:5000} as ReturnType<typeof fundingTargets>[number];
    await assert.rejects(provider.fundTrade({id:trade.id,actor:trade.maker} as never,trade,[{...target,vout:0}],"publish"),error=>{
      if(scenario==="pending")return error===pending;
      assert.ok(error instanceof PublishRefusal);
      assert.deepEqual(error.issue,scenario==="balance"?{kind:"balance",shortfall:2000}:
        scenario==="wallet"||scenario==="renewal unavailable"?{kind:"wallet"}:scenario==="listing"?{kind:"timing",suggestion:{publicDuration:21*3600}}:
        scenario==="chat"?{kind:"timing",suggestion:{publicDuration:day,paymentOptions:[{method:"cash",class:"slow",seconds:143*3600}]}}:{kind:"timing"});
      return true;
    });
    assert.equal(renewals,scenario==="balance"||scenario==="wallet"?0:1);
  });
}

test("a take that ages during input renewal never reaches wallet.send",async()=>{
  const now=Date.now(),{trade,actor}=labFixture({scene:"buyer-funded",maker:"seller",viewer:"buyer"},now);
  const terms=details(trade);
  terms.acceptedRate={...terms.rate,as_of:new Date(now-13*60000-59_000).toISOString()};
  trade.details=JSON.stringify(terms);
  const provider=new PinnedArkProvider(walletNetwork.url,()=>({operations:new Map()} as FinancialJournal),"fixture",{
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
    await assert.rejects(provider.fundTrade({id:trade.id,actor} as never,trade,[{value:5000} as never],"take",takeStanding(trade.id,actor)),/price needs updating/);
    assert.ok(renewed);
  }finally{Date.now=clock;}
});

test("publication keeps the full reserve after a late maker timeout",async()=>{
  const {contributionCoverage}=await import("./contribution-coverage");
  const now=1_800_000_000_000,{trade}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"},now);
  const terms=details(trade);
  terms.paymentOptions=terms.paymentOptions!.map(option=>({...option,seconds:14400,chatSeconds:14400}));
  terms.latestMatchAt=now/1000+terms.publicDuration+86400;
  const end=terms.latestMatchAt+terms.directFunding!.fundingWindow+(terms.reserve??ESCROW_RESERVE);
  const assess=contributionCoverage(terms,14400,"publish",5000,[]);
  const coin={txid:"maker",vout:0,value:5000,expiresAt:new Date(end*1000)};
  assert.deepEqual(assess([coin],now,true),{coins:[coin]});
  assert.deepEqual(assess([{...coin,expiresAt:new Date((end-1)*1000)}],now,true),
    {points:new Set(["maker:0"]),threshold:end-now/1000});
});

test("trade funding requires exact or returnable change from eligible inputs",async()=>{
  const {contributionCoverage}=await import("./contribution-coverage");
  const now=Date.now(),{trade}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"},now);
  const assess=contributionCoverage(details(trade),trade.trade_window!,"publish",5000,[]);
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

test("a seller reserves one input slot for its offer deposit during selection",async()=>{
  const {contributionCoverage}=await import("./contribution-coverage");
  const now=Date.now(),{trade}=labFixture({scene:"buyer-funded",maker:"seller",viewer:"seller"},now);
  const assess=contributionCoverage(details(trade),trade.trade_window!,"lock",100000,[]);
  const coins=Array.from({length:100},(_,vout)=>({txid:"aa".repeat(32),vout,value:1000,expiresAt:new Date(now+30*86400000)}));
  assert.throws(()=>assess(coins,now,false,330),/too many wallet inputs/);
  coins[0].value=2000;
  assert.deepEqual(assess(coins,now,false,330),{coins:coins.slice(0,99)});
});
