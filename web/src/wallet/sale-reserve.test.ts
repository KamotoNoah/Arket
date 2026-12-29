import {tradeCommands} from "./trade-runtime";
import {writeMember} from "../trade/storage";
import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {DefaultContractHandler,DefaultVtxo,InMemoryBatchRegistrationRepository,buildOffchainTx,identityDescriptor,type Wallet} from "@arkade-os/sdk";
import {InMemoryAssetSwapRepository,type CorridorSwapRecord} from "@arkade-os/swap";
import {fixtureSwap} from "../../test/swap-record";
import {offchainFixture,fixtureStanding} from "../../test/offchain-fixture";
import {signDirectFixture,tradeCryptoFixture} from "../../test/trade-fixture";
import {details,fundingTarget,selectTradeAmount,settlementPlan,tradeCommandSlot,verifyTradeConsent} from "../trade/model";
import {hex} from "../protocol";
import {PinnedArkProvider,walletNetwork} from "./ark";
import {escrowContract} from "./contracts";
import {FinancialJournal,localFinancialReservations,validateFunding} from "./financial";
import {reservedInputs} from "./input-exclusions";
import {deriveKeys,newPhrase} from "./keys";
import {psbtString,financialPSBT,parseSubmit,withholdCheckpoints} from "./psbt";
import {reserveSpentBy,retireSale,salePublication,saleApprovalUntil} from "./sale-reserve";
import {escrowSigner} from "./trade";
import {PublishRefusal,WalletRefusal} from "./types";

async function fixture(observed=true){
  const seller=deriveKeys(newPhrase()),sdk=await offchainFixture(undefined,false,false,seller.bitcoin,true);
  const f=await tradeCryptoFixture("seller",undefined,{buyer:deriveKeys(newPhrase()),seller},undefined,false,sdk.operatorIdentity);
  const {trade,data:d,sellerMember:member}=f;
  trade.state="matched";
  delete d.paymentReadyAt;delete d.deadline;delete d.timingProof;
  d.directFunding!.autoPairSellerMaxSats=trade.principal_sats;
  const options={pubKey:await seller.bitcoin.xOnlyPublicKey(),serverPubKey:sdk.operatorKey,
    csvTimelock:{type:"seconds" as const,value:BigInt(d.delay)}};
  const tree=new DefaultVtxo.Script(options);
  member.params=DefaultContractHandler.serializeParams(options);
  member.descriptor=await identityDescriptor(seller.bitcoin);
  member.address=d.maker.address=tree.address("tark",sdk.operatorKey).encode();
  await signDirectFixture(f);
  const draft={...trade,state:"draft" as const,taker:undefined,details:JSON.stringify({...d,taker:undefined,takerConsent:undefined,matchedAt:undefined,matchProof:undefined,
    fundingDeadline:undefined,acceptedRate:undefined,locks:[],draftExpiresAt:Math.floor(Date.now()/1000)+1800})};
  const target=fundingTarget(draft,member.actor);
  const built=buildOffchainTx(sdk.inputs,[{script:escrowContract(target.binding).pkScript,amount:5000n},
    {script:tree.pkScript,amount:100000n},{script:sdk.script.pkScript,amount:45000n}],sdk.serverUnrollScript);
  const txid=built.arkTx.id,request={signedArkTx:psbtString(await sdk.identity.sign(built.arkTx)),checkpointTxs:built.checkpoints.map(psbtString)};
  const descriptor=member.descriptor;
  const funding={destination:member.address,contracts:{
    [hex(tree.pkScript)]:{type:"default" as const,descriptor,params:member.params},
    [hex(sdk.script.pkScript)]:{type:"default" as const,descriptor,params:DefaultContractHandler.serializeParams(sdk.script.options)},
  },member,snapshot:draft,standing:fixtureStanding(member.id,member.actor)};
  const journal=new FinancialJournal(seller.accountID,seller.recovery);
  await journal.prepareFunding(request,funding);
  const response=await sdk.transport.submitTx(request.signedArkTx,request.checkpointTxs);
  const finalCheckpointTxs=await Promise.all(response.signedCheckpointTxs.map(async cp=>psbtString(await sdk.identity.sign(financialPSBT(cp)))));
  await journal.prepare(txid,{stage:"finalize",protocol:"arket.market.v1",request:{arkTxid:txid,finalCheckpointTxs},response});
  if(observed)await journal.observe(txid,async()=>true);
  const restored=new FinancialJournal(seller.accountID,seller.recovery,await localFinancialReservations(seller.accountID,seller.recovery));
  d.locks[0].txid=txid;
  trade.details=JSON.stringify(d);
  verifyTradeConsent(trade);
  const plan=settlementPlan(trade,{outcome:"pairing"});
  const actor=escrowSigner(seller,member);
  const swaps=new InMemoryAssetSwapRepository();
  const provider=new PinnedArkProvider(walletNetwork,()=>restored,seller.accountID,{
    current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
  } as never,swaps);
  const coin={txid,vout:1,value:100000,script:hex(tree.pkScript),
    expiresAt:new Date(Date.now()+30*86400_000),isSpent:false,isUnrolled:false,
    tapTree:tree.encode(),forfeitTapLeafScript:tree.forfeit()};
  const extra={...coin,txid:"fe".repeat(32),vout:0,value:5000};
  const repo=provider.exclusions.share(new InMemoryBatchRegistrationRepository());
  let selected=0;
  provider.wallet={...f.wallet,identity:seller.bitcoin,intentRepository:repo,
    contractRepository:{async getContractsPage(){return {items:[{type:"default",params:member.params,script:coin.script}]};}},
    isTransactionBusy:()=>false,isVtxoReserved:()=>false,walletRepository:{getWalletState:async()=>null},
    getSpendableVtxos:async()=>{selected++;return [extra];},
    getOperatorInfo:async()=>({vtxoMinAmount:330n,vtxoMaxAmount:-1n}),
    async getContractManager(){return {annotateVtxos:async()=>[coin]};},
    indexerProvider:{async getVtxos(){return {vtxos:[coin,...d.locks]};}},
  } as unknown as Wallet;
  return {seller,trade,plan,journal,provider,txid,request,funding,coin,member,restored,repo,swaps,draft,selected:()=>selected,
    reload:()=>localFinancialReservations(seller.accountID,seller.recovery),
    pair:(automaticSale=true,current=plan,authorize:(batch?:import("./sale-reserve").SaleObservation)=>Promise<void>=async()=>{})=>provider.pairSale(member,current,actor.signer,{automaticSale,async authorize(batch){
      await authorize(batch);
      return [{...current.locks[0],isSpent:false,isUnrolled:false,createdAt:new Date(),status:{confirmed:true}}];
    }}),
    close(){actor.raw.fill(0);f.close();}};
}

test("publication selects enough for both recipients and sends the sale to the seller wallet in the same transaction",async()=>{
  const f=await fixture();
  try{
    const stop=new WalletRefusal("Checked recipients before sending.");
    let available=5000;
    const wallet=f.provider.wallet!;
    Object.assign(wallet,{
      async getSpendableVtxos(){return [{...f.coin,value:available}];},
      async send({recipients}:{recipients:{address:string;amount:number}[]}){
        assert.deepEqual(recipients.map(r=>r.amount),[5000,100000]);
        assert.equal(recipients[1].address,f.member.address);
        assert.notEqual(recipients[0].address,recipients[1].address);
        throw stop;
      },
    });
    const publish=()=>f.provider.fundTrade(f.member,f.draft,async()=>f.funding.standing,{authorize:async()=>{}});
    await assert.rejects(publish,PublishRefusal);
    available=105000;
    await assert.rejects(publish,error=>error===stop);
  }finally{f.close();}
});

test("legacy publication checks both deposits and only its reserved sale in one request after reload",async t=>{
  const f=await fixture();
  try{
    const expected=[{txid:f.txid,vout:1}];
    assert.deepEqual(reservedInputs(f.journal.operations.values()),expected);
    assert.deepEqual(await f.repo.getLockedVtxoOutpoints(),expected);
    const reads=t.mock.method(f.provider.wallet!.indexerProvider,"getVtxos");
    const {payout,operation}=await f.pair(true,f.plan,async batch=>{
      assert.ok(batch);
      const result=await batch;
      assert.deepEqual(result.escrow.vtxos,details(f.trade).locks);
      assert.deepEqual(result.sale.vtxos,[f.coin]);
    });
    assert.equal(reads.mock.callCount(),1);
    assert.deepEqual(reads.mock.calls[0].arguments[0],{outpoints:[
      ...details(f.trade).locks.map(({txid,vout})=>({txid,vout})),...expected,
    ]});
    assert.equal(operation,financialPSBT(payout.signedArkTx).id);
    assert.deepEqual(parseSubmit(payout).inputs.map(({txid,vout})=>({txid,vout})),[{txid:f.txid,vout:0},...expected]);
    assert.equal(financialPSBT(payout.signedArkTx).getOutput(0).amount,105000n);
    const spend={stage:"submit" as const,protocol:"arket.market.v1" as const,request:withholdCheckpoints(payout),payment:{destination:f.member.address,
      member:f.member,snapshot:f.plan.snapshot(),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs}};
    assert.equal(reserveSpentBy(spend),f.txid);
    spend.payment.member={...f.member,actor:f.trade.taker!};
    assert.equal(reserveSpentBy(spend),undefined);
    assert.equal(f.selected(),0);
    await writeMember(f.member);
    const payload={locks:f.plan.locks,securePrincipal:f.trade.principal_sats,payout};
    const packed=JSON.stringify(payload);
    const slot=tradeCommandSlot({trade_id:f.trade.id,action:"pair_bond",expected_revision:f.trade.revision,payload:packed});
    const owner=tradeCommands(f.seller,"01".repeat(32),{journal:f.restored});
    await owner.saveCommand(f.trade,"pair_bond",payload,packed,slot);
    assert.deepEqual(f.restored.reservations.inputs,expected);
    await assert.rejects(f.pair(),/another saved operation/);
    const op=f.journal.operations.get(f.txid)!;
    assert.ok(op.saleUntil);
    assert.deepEqual(reservedInputs([{...op,saleUntil:1}]),[]);
    const done={...op,id:"01".repeat(32),saleUntil:undefined,stages:new Map(op.stages)};
    done.stages.set("observed",{stage:"observed",arkTxid:done.id,spentSale:f.txid});
    assert.deepEqual(reservedInputs([op,done]),[]);
  }finally{f.close();}
});

for(const change of ["spent","retired"] as const)
test(`the exact sale reserve is checked again if ${change} during escrow admission`,async t=>{
  const f=await fixture();
  t.after(()=>f.close());
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  let reads=0;
  t.mock.method(f.provider.wallet!.indexerProvider,"getVtxos",async()=>{
    reads++;
    return {vtxos:reads===1?[f.coin]:[]};
  });
  const attempt=f.pair(true,f.plan,async()=>{
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(reads,1);
    if(change==="spent")t.mock.timers.tick(31_000);
    else f.restored.operations.get(f.txid)!.saleUntil=0;
  });
  await assert.rejects(attempt,/sale reserve/);
  assert.equal(reads,change==="spent"?2:1);
  assert.equal(f.selected(),0);
  assert.equal(f.provider.preparing,false);
});

for(const owner of ["SDK intent","swap"] as const)
test(`pairing exempts only the publication when a late ${owner} claims its sale reserve`,async t=>{
  const f=await fixture();
  t.after(()=>f.close());
  const point={txid:f.txid,vout:1},other={txid:"fe".repeat(32),vout:0};
  assert.deepEqual(await f.repo.financialLocks(f.txid),[]);
  // Inject a claim after the reserve is read, before escrow admission returns.
  const attempt=f.pair(true,f.plan,async()=>{
    await new Promise<void>(resolve=>setImmediate(resolve));
    if(owner==="SDK intent"){
      await f.repo.saveBatchRegistration({proofTxId:f.txid,proofInputs:[point],state:"waiting_for_batch",
        registerProof:"proof",registerProofMessage:"register",deleteProof:"delete",deleteProofMessage:"delete",
        createdAt:1,updatedAt:1,partialForfeits:[]});
    }else{
      await f.swaps.saveSwapRecord(fixtureSwap("lightning_send","saved-rfq","pending",{
        attempts:[{kind:"fund",inputs:[point],transaction:{id:f.txid,phase:"submit_attempted"}}] as CorridorSwapRecord["attempts"],
      }));
    }
  });
  await assert.rejects(attempt,owner==="SDK intent"?/saved SDK settlement/:/saved Lightning attempt/);
  assert.deepEqual(await f.repo.financialLocks(f.txid),[point]);
  assert.equal((await f.repo.getLockedVtxoOutpoints()).some(p=>p.txid===other.txid&&p.vout===other.vout),false);
  assert.deepEqual(f.restored.reservations.inputs,[]);
  assert.equal(f.provider.preparing,false);
});

test("a retired publication releases its own sale amount across restarts and cannot auto-pair",async()=>{
  const f=await fixture();
  try{
    const d=details(f.trade);
    await retireSale(f.restored,{...d,generation:crypto.randomUUID()},()=>{});
    for(const field of ["actor","trade_id"] as const){
      const other=details(f.trade);
      other.makerConsent.command[field]=crypto.randomUUID();
      await retireSale(f.restored,other,()=>{});
    }
    assert.deepEqual(await f.repo.getLockedVtxoOutpoints(),[{txid:f.txid,vout:1}]);
    await retireSale(f.restored,details(f.trade),()=>{});
    assert.deepEqual(await f.repo.getLockedVtxoOutpoints(),[]);
    assert.deepEqual(reservedInputs(await f.reload()),[]);
    await assert.rejects(f.pair(),/reserve/);
  }finally{f.close();}
});

test("restoring a retired sale releases only its output before the original funding is observed",async()=>{
  const f=await fixture(false);
  try{
    const inputs=parseSubmit(f.request).inputs.map(({txid,vout})=>({txid,vout}));
    assert.deepEqual(await f.repo.getLockedVtxoOutpoints(),[...inputs,{txid:f.txid,vout:1}]);
    await retireSale(f.restored,details(f.trade),()=>{});
    assert.deepEqual(await f.repo.getLockedVtxoOutpoints(),inputs);
    assert.deepEqual(reservedInputs(await f.reload()),inputs);
    await f.restored.observe(f.txid,async()=>true);
    assert.deepEqual(reservedInputs(await f.reload()),[]);
  }finally{f.close();}
});

test("automatic funding cannot use another publication, changed mandate, short-lived output, extra coins or dust",async t=>{
  const f=await fixture();
  try{
    const original=details(f.trade);
    assert.equal(saleApprovalUntil(f.funding),original.latestMatchAt+original.directFunding.fundingWindow);
    const invalid={...f.draft,details:JSON.stringify({...details(f.draft),latestMatchAt:0})};
    assert.throws(()=>saleApprovalUntil({...f.funding,snapshot:invalid}),/signed deadline/);
    const unsigned={...original,directFunding:{fundingWindow:original.directFunding.fundingWindow}};
    assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify(unsigned)}),/signed funding/);
    const operation=f.restored.operations.get(f.txid)!;
    assert.equal(salePublication(f.plan,f.member,{...operation,id:"ee".repeat(32)}),undefined);
    assert.equal(salePublication(f.plan,{...f.member,generation:crypto.randomUUID()},operation),undefined);
    const missing={...f.funding.contracts};
    delete missing[f.coin.script];
    assert.throws(()=>validateFunding(f.request,{...f.funding,contracts:missing}),/reserve/);
    f.coin.value--;
    await assert.rejects(f.pair(),/reserve/);
    f.coin.value++;const expiry=f.coin.expiresAt;
    f.coin.expiresAt=new Date(Date.now()+500000);
    await assert.rejects(f.pair(),/deposit covers|funds|reserve/);
    f.coin.expiresAt=expiry;
    const atRate=(rate:string)=>settlementPlan(selectTradeAmount(f.trade,f.trade.fiat_minor,{...original.rate,rate}),{outcome:"pairing"});
    await assert.rejects(f.pair(true,atRate("100100")),/change/);
    const more=atRate("99000");
    await assert.rejects(f.pair(true,more),/reserve/);
    assert.equal(f.selected(),0);
    t.mock.method(f.provider.wallet!.indexerProvider,"getVtxos",async()=>{
      await Promise.resolve();
      assert.equal(f.selected(),1,"manual eligibility and reserve checks overlap");
      return {vtxos:[f.coin]};
    });
    const {payout:manual,operation:manualID}=await f.pair(false,more);
    assert.equal(manualID,financialPSBT(manual.signedArkTx).id);
    assert.equal(financialPSBT(manual.signedArkTx).getOutput(0).amount,BigInt(more.trade.principal_sats)+5000n);
    assert.equal(f.selected(),1);
  }finally{f.close();}
});
