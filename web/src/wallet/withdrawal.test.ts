import {test} from "node:test";
import assert from "node:assert/strict";
import {ArkAddress,TxType,DefaultVtxo,OnchainWallet,SingleKey,Transaction,type Wallet,type ExtendedVirtualCoin} from "@arkade-os/sdk";
import {arkOnly} from "./ark";
import {prepareWithdrawal,assertSettlementIntent,withdrawalDetails,settlementBinding,withdrawalSession,sdkWithdrawal,intentBinding,type ObservedIntent} from "./withdrawal";
import {withdrawalScript} from "./destination";
import {observeBoarding,observeWithdrawalBitcoin,type BoardingRecord} from "./boarding";
import {hex} from "../protocol";
import {walletActivity,walletActivityReader,arkHistory} from "./activity";
import type {FinancialOperation,FinancialRecord} from "./financial";
import "fake-indexeddb/auto";
import {generateSecretKey} from "nostr-tools/pure";
import {queueRecovery,saveBitcoinStatus} from "./recovery-store";

async function setup(){
  const owner=SingleKey.fromRandomBytes(),operator=SingleKey.fromRandomBytes(),tree=new DefaultVtxo.Script({pubKey:await owner.xOnlyPublicKey(),serverPubKey:await operator.xOnlyPublicKey(),csvTimelock:{type:"seconds",value:2048n}});
  const address=new ArkAddress(await operator.xOnlyPublicKey(),tree.pkScript.slice(2),"tark").encode();
  const destination=(await OnchainWallet.create(owner,"mutinynet",arkOnly)).address;
  const coin={txid:"01".repeat(32),vout:0,value:42000,tapTree:tree.encode(),isPreconfirmed:false} as ExtendedVirtualCoin;
  let effects=0;const fees={intentFee:{offchainInput:"11.0",offchainOutput:"13.0",onchainInput:"0.0",onchainOutput:"101.0"},txFeeRate:"1"};
  const wallet={arkProvider:{getInfo:async()=>({fees,dust:330n,vtxoMaxAmount:-1n})},getAddress:async()=>address,
    getSpendableVtxos:async(options:Record<string,unknown>)=>{assert.equal(options.requireSynced,true);assert.equal(options.maxSyncAgeMs,0);
      assert.equal(options.withRecoverable,false);assert.equal(options.withUnrolled,false);assert.equal(options.genericallySpendableOnly,true);return [coin];},
    settle:async()=>{effects++;throw new Error("preview reached signing");},dustAmount:330n} as unknown as Wallet;
  return {wallet,fees,destination,address,coin,tree,owner,effects:()=>effects};
}
test("public Ramps withdrawal preview delivers exact net amount and includes input/change fees without signing",async()=>{
  const f=await setup(),plan=await prepareWithdrawal(f.wallet,f.destination,"20000");
  assert.equal(plan.review.amount,"20000");assert.equal(plan.review.fee,"125");assert.equal(plan.review.change,"21875");assert.equal(plan.review.total,"20125");assert.equal(f.effects(),0);
  assert.equal(plan.params.outputs[0].amount,20000n);assert.equal(plan.params.outputs[1].address,f.address);
  const next=await prepareWithdrawal(f.wallet,f.destination,"20000");assert.equal(plan.binding,next.binding);
  f.fees.intentFee.onchainOutput="102.0";assert.notEqual((await prepareWithdrawal(f.wallet,f.destination,"20000")).binding,plan.binding);
});
test("full Ramps sweep has no Ark change and deducts only input/native fees",async()=>{
  const f=await setup(),plan=await prepareWithdrawal(f.wallet,f.destination);
  assert.equal(plan.review.amount,"41888");assert.equal(plan.review.fee,"112");assert.equal(plan.review.change,"0");assert.equal(plan.params.outputs.length,1);assert.equal(f.effects(),0);
});
test("funded preview lookup failures and unknown SDK failures never report insufficient funds or leak their cause",async()=>{
  const f=await setup(),review=await prepareWithdrawal(f.wallet,f.destination,"20000"),lookup=f.wallet.getSpendableVtxos;
  for(const cause of [new Error("private provider detail"),new Error("selected vtxos net 0 sats, 20000 needed to deliver 20000 exactly (20000 + a 0 sat exit fee)")]){
    f.wallet.getSpendableVtxos=async()=>{throw cause;};
    await assert.rejects(prepareWithdrawal(f.wallet,f.destination,"20000"),error=>{
      assert.match((error as Error).message,/could not be checked.*Retry/);assert.doesNotMatch((error as Error).message,/exceeds|private provider|selected vtxos/);return true;
    });
  }
  f.wallet.getSpendableVtxos=lookup;
  assert.equal((await prepareWithdrawal(f.wallet,f.destination,"20000")).binding,review.binding);
  await assert.rejects(prepareWithdrawal(f.wallet,f.destination,"1000000"),/amount plus fees exceeds available funds/);
  f.fees.intentFee.onchainOutput="not a fee program";
  await assert.rejects(prepareWithdrawal(f.wallet,f.destination,"20000"),/could not be checked/);
  assert.equal(f.effects(),0);
});
test("withdrawal rejects wrong network, dust, insufficient funds and invalid amounts before any effect",async()=>{
  const f=await setup();
  for(const amount of ["0","-1","1.2","9007199254740992","1000000","100","41900"])
    await assert.rejects(prepareWithdrawal(f.wallet,f.destination,amount));
  assert.throws(()=>withdrawalScript("invalid"));
  const mainnet=(await OnchainWallet.create(f.owner,"bitcoin",arkOnly)).address;
  await assert.rejects(prepareWithdrawal(f.wallet,mainnet,"20000"));assert.equal(f.effects(),0);
  // A 400-sat legacy output passes Ramps' recipient checks but is dust under
  // standard Core policy. No participant signature or intent may be created.
  const legacy="mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn";
  await assert.rejects(prepareWithdrawal(f.wallet,legacy,"400"),/at least 546 sats/);
  assert.equal((await prepareWithdrawal(f.wallet,legacy,"546")).review.amount,"546");assert.equal(f.effects(),0);
});
test("signed intent binding rejects altered inputs, destinations, amounts and native indices",async()=>{
  const f=await setup(),plan=await prepareWithdrawal(f.wallet,f.destination,"20000"),tx=new Transaction();
  tx.addInput({txid:"00".repeat(32),index:0});tx.addInput({txid:f.coin.txid,index:f.coin.vout,witnessUtxo:{amount:42000n,script:f.tree.pkScript}});
  tx.addOutputAddress(f.destination,20000n,(await import("@arkade-os/sdk")).getNetwork("mutinynet"));tx.addOutput({amount:21875n,script:f.tree.pkScript});
  const intent={proof:Buffer.from(tx.toPSBT()).toString("base64"),message:{type:"register",onchain_output_indexes:[0],cosigners_public_keys:[]}} as unknown as Parameters<typeof assertSettlementIntent>[0];
  assert.doesNotThrow(()=>assertSettlementIntent(intent,plan));assert.deepEqual(withdrawalDetails(intent),{address:f.destination,amount:"20000",fee:"125"});
  for(const field of ["input","value","script","amount","index"]){
    const altered=tx.clone(),message=structuredClone(intent.message);
    if(field==="input")altered.updateInput(1,{index:1},true);
    if(field==="value")altered.updateInput(1,{witnessUtxo:{amount:42001n,script:f.tree.pkScript}},true);
    if(field==="script")altered.updateOutput(0,{script:Uint8Array.from([0x51])},true);
    if(field==="amount")altered.updateOutput(0,{amount:20001n},true);
    if(field==="index")message.onchain_output_indexes=[1];
    assert.throws(()=>assertSettlementIntent({proof:Buffer.from(altered.toPSBT()).toString("base64"),message},plan));
  }
  const altered=structuredClone(plan.params);altered.inputs[0].vout++;assert.notEqual(settlementBinding(altered),plan.binding);
});
test("native-only observation checks the exact root and all original input retirement, never an empty all-wallet query",async()=>{
  const f=await setup(),root=new Transaction(),proof=new Transaction();root.addInput({txid:"02".repeat(32),index:0});
  root.addOutputAddress(f.destination,20000n,(await import("@arkade-os/sdk")).getNetwork("mutinynet"));
  proof.addInput({txid:"00".repeat(32),index:0});proof.addInput({txid:f.coin.txid,index:0,witnessUtxo:{amount:42000n,script:f.tree.pkScript}});proof.addOutput(root.getOutput(0));
  const initial={stage:"boarding",request:{withdrawal:true,intent:{proof:Buffer.from(proof.toPSBT()).toString("base64"),message:{onchain_output_indexes:[0]}}}} as Extract<BoardingRecord,{stage:"boarding"}>;
  const final={stage:"boarding-finalize",request:{kind:"boarding-finalize",commitmentTx:Buffer.from(root.toPSBT()).toString("base64")},exits:[]} as Extract<BoardingRecord,{stage:"boarding-finalize"}>;
  let coins:any[]=[];const queries:unknown[]=[];
  const bitcoin={getRawTransaction:async()=>root.unsignedTx,getTxStatus:async()=>({confirmed:false as const})};
  const observer=observeBoarding({getVtxos:async options=>{assert.ok(options?.outpoints?.length);queries.push(options);return {vtxos:coins};}},bitcoin);
  assert.equal(await observer(initial,final),false);
  const coin={txid:f.coin.txid,vout:0,script:hex(f.tree.pkScript),value:42000,settledBy:""};coins=[coin];assert.equal(await observer(initial,final),false);
  coins=[{...coin,settledBy:root.id}];assert.equal(await observer(initial,final),true);
  coins=[coin,coin];await assert.rejects(observer(initial,final));
  assert.equal(await observeWithdrawalBitcoin(initial,final,{...bitcoin,getRawTransaction:async()=>{throw new Error("outage");}}),false);
  await assert.rejects(observeWithdrawalBitcoin(initial,final,{...bitcoin,getRawTransaction:async()=>proof.unsignedTx}));assert.equal(queries.length,4);
});

test("cancelled withdrawal has no native transaction; completion and local confirmation remain distinct in the existing Activity projection",async()=>{
  const f=await setup(),tx=new Transaction();tx.addInput({txid:"00".repeat(32),index:0});tx.addInput({txid:f.coin.txid,index:0,witnessUtxo:{amount:42000n,script:f.tree.pkScript}});
  tx.addOutputAddress(f.destination,41888n,(await import("@arkade-os/sdk")).getNetwork("mutinynet"));
  const initial={stage:"boarding",request:{kind:"boarding-register",withdrawal:true,intent:{proof:Buffer.from(tx.toPSBT()).toString("base64"),message:{onchain_output_indexes:[0]}}}} as Extract<BoardingRecord,{stage:"boarding"}>;
  const op={id:tx.id,status:"observed",backupPending:false,stages:new Map<string,FinancialRecord>([["boarding",initial],["boarding-aborted",{stage:"boarding-aborted",arkTxid:tx.id}]])} as FinancialOperation;
  const records={operations:[op]},rows=walletActivity([],records);
  assert.equal(rows[0].status,"cancelled");assert.equal(rows[0].txid,undefined);
  const account=crypto.randomUUID(),key=generateSecretKey(),saved=await queueRecovery(account,key,`financial:${tx.id}:boarding`,initial,true);
  const history=arkHistory({getTransactionHistory:async()=>[]} as unknown as Wallet),reader=walletActivityReader(account,history,()=>records);
  try{
    const request={account,ids:[tx.id]};assert.equal((await reader.read(request)).items[0].status,"cancelled");
    op.stages.delete("boarding-aborted");op.stages.set("boarding-finalize",{stage:"boarding-finalize",request:{kind:"boarding-finalize",commitmentTx:Buffer.from(tx.toPSBT()).toString("base64")},exits:[]});
    op.stages.set("observed",{stage:"observed",arkTxid:tx.id});
    assert.equal((await reader.read(request)).items[0].status,"broadcast");
    await saveBitcoinStatus(account,saved.entity,saved.event.id,{txid:tx.id,confirmed:true,checkedAt:Date.now()});
    assert.equal((await reader.read(request)).items[0].status,"confirmed");
  }finally{reader.close();key.fill(0);}
});


const available=()=>({bitcoinBusy:false});
const notPending=async()=>false;

test("withdrawal owner retains review on failed recheck and coalesces confirmation outside execution",async()=>{
  const f=await setup(),plan=await prepareWithdrawal(f.wallet,f.destination,"10000");
  let fail=false,effects=0,checks=0,release!:()=>void,entered!:()=>void;
  const held=new Promise<void>(r=>{release=r;}),started=new Promise<void>(r=>{entered=r;});
  const phases:string[]=[],session=withdrawalSession({
    async prepareWithdrawal(){if(fail)throw new Error("Financial withdrawal could not be checked");return plan;},
    ordinaryPending:notPending,
    async withdraw(){effects++;return "operation";},
    async checkWithdrawal(){checks++;entered();await held;return true;},
  },next=>{phases.push(next.phase);},async()=>{},()=>{});
  try{
    await session.command({method:"withdrawal",action:"review",address:f.destination,amount:"10000"},available);fail=true;
    await assert.rejects(session.command({method:"withdrawal",action:"send",id:plan.review.id},available),/could not be checked/);
    assert.deepEqual(phases,["review"]);assert.equal(effects,0);
    const checking=session.check("operation");await started;
    assert.equal(session.check("operation"),checking);
    await assert.rejects(session.check("other"),/already pending/);
    fail=false;await session.command({method:"withdrawal",action:"send",id:plan.review.id},available);await session.running;
    assert.equal(effects,1);assert.equal(checks,1);release();await checking;
  }finally{release();session.close();}
});

test("closed withdrawal owner suppresses delayed preview and Bitcoin status",async()=>{
  const f=await setup(),plan=await prepareWithdrawal(f.wallet,f.destination,"10000");
  let release!:()=>void,published=0;
  const held=new Promise<void>(r=>{release=r;});
  const session=withdrawalSession({ordinaryPending:notPending,prepareWithdrawal:async()=>{await held;return plan;},withdraw:async()=>"unused",
    checkWithdrawal:async()=>{await held;return true;}},()=>{published++;},async()=>{},()=>{});
  const review=assert.rejects(session.command({method:"withdrawal",action:"review",address:f.destination},available),/session changed/),check=assert.rejects(session.check("saved"),/session changed/);
  session.close();release();await Promise.all([review,check]);assert.equal(published,0);
});

test("a missing dispatch receipt is explicit uncertainty, not failed or cancelled settlement",async()=>{
  const f=await setup(),plan=await prepareWithdrawal(f.wallet,f.destination,"10000");
  const phases:{phase:string;stage:string}[]=[],session=withdrawalSession({ordinaryPending:notPending,prepareWithdrawal:async()=>plan,
    withdraw:async()=>{throw Object.assign(new Error("Writer coordination: exact reply unavailable"),{code:"financial_uncertain"});},
    checkWithdrawal:async()=>false},next=>{phases.push(next);},async()=>{assert.fail("no observation exists");},()=>{});
  try{
    await session.command({method:"withdrawal",action:"review",address:f.destination},available);
    await session.command({method:"withdrawal",action:"send",id:plan.review.id},available);await session.running;
    assert.equal(phases.at(-1)?.phase,"paused");
    assert.equal(phases.at(-1)?.stage,"The withdrawal result is not confirmed. Your withdrawal record is saved.");
  }finally{session.close();}
});

test("withdrawal publishes its returned ID before observation and retains it if observation fails",async()=>{
  const f=await setup(),plan=await prepareWithdrawal(f.wallet,f.destination,"10000");
  const states:NonNullable<import("./types").WalletState["withdrawal"]>[]=[];
  let effects=0,release!:()=>void,entered!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;}),observing=new Promise<void>(resolve=>{entered=resolve;});
  const session=withdrawalSession({ordinaryPending:notPending,prepareWithdrawal:async()=>plan,
    withdraw:async()=>{effects++;return "submitted-withdrawal";},checkWithdrawal:async()=>true},
    state=>states.push(state),async id=>{
      assert.equal(id,"submitted-withdrawal");entered();await held;
      throw new Error("fixture observation unavailable");
    },()=>{});
  try{
    await session.command({method:"withdrawal",action:"review",address:f.destination,amount:"10000"},available);
    await session.command({method:"withdrawal",action:"send",id:plan.review.id},available);await observing;
    const submitted=states.at(-1);
    assert.equal(submitted?.id,"submitted-withdrawal","publish before awaiting observation");
    assert.equal(submitted?.phase,"running");
    release();await session.running;
    const paused=states.at(-1);
    assert.equal(paused?.id,"submitted-withdrawal");assert.equal(paused?.phase,"paused");
    assert.equal(paused?.amount,"10000");assert.equal(paused?.address,f.destination);
    assert.match(paused?.stage??"",/withdrawal result is not confirmed/i);
    assert.doesNotMatch(JSON.stringify(paused),/not submitted|could not start|fixture observation/i);
    await assert.rejects(session.command({method:"withdrawal",action:"send",id:plan.review.id},available),/exact review/);
    assert.equal(effects,1,"a failed observation must not resubmit");
  }finally{release();session.close();}
});


test("SDK withdrawal observation requires its exact Bitcoin output and every bound input",async()=>{
  const f=await setup(),proof=new Transaction(),commitment=new Transaction();
  proof.addInput({txid:"00".repeat(32),index:0});
  proof.addInput({txid:f.coin.txid,index:0,witnessUtxo:{amount:42000n,script:f.tree.pkScript}});
  commitment.addInput({txid:"02".repeat(32),index:0});
  commitment.addOutputAddress(f.destination,20000n,(await import("@arkade-os/sdk")).getNetwork("mutinynet"));
  proof.addOutput(commitment.getOutput(0));
  const saved={proofTxId:proof.id,registerProof:Buffer.from(proof.toPSBT()).toString("base64"),
    registerProofMessage:JSON.stringify({type:"register",onchain_output_indexes:[0]}),commitmentTransactionId:commitment.id,state:"batch_succeeded"};
  const repository={updateIntentObservation:async()=>true,getBatchRegistrationsPage:async(filter:import("@arkade-os/sdk").IntentFilter)=>({items:filter.proofTxIds?
    filter.proofTxIds.includes(proof.id)?[saved]:[]:[saved]})} as unknown as import("@arkade-os/sdk").IntentRepository;
  const coin={txid:f.coin.txid,vout:0,script:hex(f.tree.pkScript),value:42000,settledBy:commitment.id};
  let coins=[coin];
  Object.defineProperty(f.wallet,"indexerProvider",{value:{getVtxos:async()=>({vtxos:coins})}});
  const bitcoin={getRawTransaction:async()=>commitment.unsignedTx,getTxStatus:async()=>({confirmed:false as const})};
  const observed=await sdkWithdrawal(f.wallet,repository,bitcoin,proof.id);
  assert.equal(observed?.phase,"broadcast");assert.equal(observed?.amount,"20000");
  assert.equal((await sdkWithdrawal(f.wallet,repository,bitcoin,commitment.id))?.id,proof.id);
  assert.equal(await sdkWithdrawal(f.wallet,repository,bitcoin,"ff".repeat(32)),undefined,"substring search cannot admit a different receipt");
  coins=[];assert.equal((await sdkWithdrawal(f.wallet,repository,bitcoin,proof.id))?.phase,"paused");
  coins=[coin,coin];assert.equal((await sdkWithdrawal(f.wallet,repository,bitcoin,proof.id))?.phase,"paused");
  coins=[{...coin,value:41000}];await assert.rejects(sdkWithdrawal(f.wallet,repository,bitcoin,proof.id),/input observation differs/);
  coins=[coin];await assert.rejects(sdkWithdrawal(f.wallet,repository,{...bitcoin,getRawTransaction:async()=>proof.unsignedTx},proof.id),/Bitcoin recipient or amount differs/);
  await assert.rejects(sdkWithdrawal(f.wallet,repository,bitcoin,proof.id,()=>false),/session changed/);
});


test("fresh Activity reads SDK withdrawal amounts and fees without Bitcoin requests or duplicate commitment rows",async()=>{
  const f=await setup(),proof=new Transaction();
  proof.addInput({txid:"00".repeat(32),index:0});
  proof.addInput({txid:f.coin.txid,index:0,witnessUtxo:{amount:42000n,script:f.tree.pkScript}});
  proof.addOutputAddress(f.destination,30000n,(await import("@arkade-os/sdk")).getNetwork("mutinynet"));
  proof.addOutput({script:f.tree.pkScript,amount:11500n});
  const saved={proofTxId:proof.id,registerProof:Buffer.from(proof.toPSBT()).toString("base64"),
    registerProofMessage:JSON.stringify({type:"register",onchain_output_indexes:[0]}),commitmentTransactionId:"cd".repeat(32),state:"batch_succeeded",createdAt:1700000000000};
  Object.assign(saved,{withdrawalObservation:{binding:intentBinding(saved as ObservedIntent),txid:saved.commitmentTransactionId,confirmed:true,checkedAt:Date.now()}});
  let reads=0;
  const repository={getBatchRegistrationsPage:async()=>{reads++;return {items:[saved]};}} as unknown as import("@arkade-os/sdk").IntentRepository;
  const wallet={intentRepository:repository,getTransactionHistory:async()=>[{key:{arkTxid:"",boardingTxid:"",commitmentTxid:saved.commitmentTransactionId},type:TxType.TxSent,amount:30500,settled:true,createdAt:saved.createdAt}],
    onchainProvider:new Proxy({},{get(){assert.fail("Activity must not contact Bitcoin");}})} as unknown as Wallet;
  for(let restore=0;restore<2;restore++){
    const history=arkHistory(wallet),reader=walletActivityReader("sdk-withdrawal",history,()=>({operations:[],withdrawal:{id:proof.id,phase:"confirmed",stage:"Confirmed",txid:saved.commitmentTransactionId}}));
    const before=reads;
    try{
      assert.equal(reads,before);
      const page=await reader.read({account:"sdk-withdrawal",ids:[]});
      assert.equal(page.items.length,1);assert.equal(page.items[0].amount,30000);assert.equal(page.items[0].fee,500);
      assert.equal(page.items[0].address,f.destination);assert.equal(page.items[0].status,"confirmed");
      await reader.read({account:"sdk-withdrawal",ids:[proof.id]});assert.equal(reads,before+1,"unchanged Activity reuses its lazy snapshot");
    }finally{reader.close();}
  }
});

test("per-intent observations survive selection and reload; unrelated Ark hints read and decode zero unchanged intents",async t=>{
  const f=await setup(),records:ObservedIntent[]=[];
  for(let index=0;index<1000;index++){
    const proof=new Transaction();proof.addInput({txid:"00".repeat(32),index:0});
    proof.addInput({txid:f.coin.txid,index,witnessUtxo:{amount:42000n,script:f.tree.pkScript}});
    proof.addOutputAddress(f.destination,30000n,(await import("@arkade-os/sdk")).getNetwork("mutinynet"));
    records.push({proofTxId:proof.id,registerProof:Buffer.from(proof.toPSBT()).toString("base64"),registerProofMessage:JSON.stringify({type:"register",onchain_output_indexes:[0]}),
      commitmentTransactionId:"cd".repeat(32),state:"batch_succeeded",createdAt:index} as ObservedIntent);
  }
  records[0].withdrawalObservation={binding:intentBinding(records[0]),txid:records[0].commitmentTransactionId!,confirmed:true,checkedAt:Date.now()};
  records[1].state="cancelled";records[1].unsubmitted=intentBinding(records[1]);
  records[2].state="cancelled";records[3].state="batch_failed";
  records[3].withdrawalObservation={binding:"wrong",txid:records[3].commitmentTransactionId!,confirmed:true,checkedAt:Date.now()};
  records[999].registerProof="malformed";
  let rows=0,decodes=0,pages=0;
  const repository={getBatchRegistrationsPage:async(request?:import("@arkade-os/sdk").IntentFilter,page?:{after?:string})=>{
    pages++;const all=request?.proofTxIds?records.filter(row=>request.proofTxIds!.includes(row.proofTxId)):records;
    const start=Number(page?.after??0),items=all.slice(start,start+500);rows+=items.length;
    return {items,nextCursor:start+500<all.length?String(start+500):undefined};
  }} as unknown as import("@arkade-os/sdk").IntentRepository;
  const decode=Transaction.fromPSBT;t.mock.method(Transaction,"fromPSBT",(...args:Parameters<typeof decode>)=>{decodes++;return decode(...args);});
  const wallet={intentRepository:repository,getTransactionHistory:async()=>[]} as unknown as Wallet;
  const selected={id:records[4].proofTxId,phase:"paused" as const,stage:"Waiting"};
  for(let reopen=0;reopen<2;reopen++){
    const history=arkHistory(wallet),reader=walletActivityReader("intent-events",history,()=>({operations:[],withdrawal:selected}));
    try{
      const start=performance.now();await history.read();t.diagnostic(`1000-intent projection ${Math.round(performance.now()-start)}ms; rows=${rows}, decodes=${decodes}`);
      const statuses=()=>new Map(history.withdrawals.map(row=>[row.id,row.status]));
      assert.equal(statuses().size,999,"one malformed retained intent cannot suppress other receipts");
      assert.equal(statuses().get(records[0].proofTxId),"confirmed");assert.equal(statuses().get(records[1].proofTxId),"cancelled");
      assert.equal(statuses().get(records[2].proofTxId),"submitted");assert.equal(statuses().get(records[3].proofTxId),"submitted");
      const before={rows,decodes,pages};const warm=performance.now();history.invalidate("ark");await history.read();
      t.diagnostic(`Unrelated Ark hint: ${Math.round(performance.now()-warm)}ms, 0 intent rows/decodes`);
      assert.deepEqual({rows,decodes,pages},before,"ordinary Ark event does no withdrawal work");
      selected.id=records[5].proofTxId;
      await reader.read({account:"intent-events",ids:[records[0].proofTxId]});
      assert.equal(statuses().get(records[0].proofTxId),"confirmed");
      records[4].withdrawalObservation={binding:intentBinding(records[4]),txid:records[4].commitmentTransactionId!,confirmed:true,checkedAt:Date.now()};
      for(let i=0;i<20;i++)history.invalidate("withdrawal",records[4].proofTxId);
      await history.read();assert.equal(rows,before.rows+1);assert.equal(decodes,before.decodes,"an intent-state observation does not decode the unchanged proof");
      assert.equal(statuses().get(records[4].proofTxId),"confirmed");
      history.invalidate();await history.read();assert.equal(rows,before.rows+1001,"explicit refresh still enumerates durable intents");
    }finally{reader.close();}
  }
});

test("withdrawal observations atomically preserve concurrent SDK rounds, forfeits and reservations across reload",async t=>{
  const {IndexedDBIntentRepository,collectIntents}=await import("@arkade-os/sdk");
  const {durableSdkIntents}=await import("./sdk-maintenance");
  const f=await setup(),proof=new Transaction(),commitment=new Transaction();
  proof.addInput({txid:"00".repeat(32),index:0});proof.addInput({txid:f.coin.txid,index:0,witnessUtxo:{amount:42000n,script:f.tree.pkScript}});
  commitment.addInput({txid:"02".repeat(32),index:0});commitment.addOutputAddress(f.destination,20000n,(await import("@arkade-os/sdk")).getNetwork("mutinynet"));proof.addOutput(commitment.getOutput(0));
  const name=`withdrawal-atomic-${crypto.randomUUID()}`,native=new IndexedDBIntentRepository(name),repository=durableSdkIntents(native);
  const original:ObservedIntent={proofTxId:proof.id,registerProof:Buffer.from(proof.toPSBT()).toString("base64"),registerProofMessage:JSON.stringify({type:"register",onchain_output_indexes:[0]}),
    commitmentTransactionId:commitment.id,state:"batch_in_progress",createdAt:1,updatedAt:1,deleteProof:"signed-delete",deleteProofMessage:"delete",partialForfeits:[],proofInputs:[{txid:f.coin.txid,vout:0}]};
  t.after(()=>native[Symbol.asyncDispose]());
  Object.defineProperty(f.wallet,"indexerProvider",{value:{getVtxos:async()=>({vtxos:[{txid:f.coin.txid,vout:0,script:hex(f.tree.pkScript),value:42000,settledBy:commitment.id}]})}});
  let beforeObservation:()=>Promise<void>=async()=>{};
  const bitcoin={getRawTransaction:async()=>{await beforeObservation();return commitment.unsignedTx;},getTxStatus:async()=>({confirmed:true as const,blockHeight:100,blockTime:1000})};
  for(const observationFirst of [false,true]){
    await native.clear();await repository.saveBatchRegistration(original);
    const completed={...original,state:"batch_succeeded" as const,batchId:"observed-round",partialForfeits:["exact-signed-forfeit"]};
    beforeObservation=async()=>{if(!observationFirst)await repository.saveBatchRegistration(completed);};
    assert.equal((await sdkWithdrawal(f.wallet,repository,bitcoin,proof.id))?.phase,"confirmed");
    if(observationFirst)await repository.saveBatchRegistration(completed);
    const reopened=new IndexedDBIntentRepository(name);
    try{
      const [saved]=await collectIntents(reopened);assert.equal(saved.state,"batch_succeeded");assert.equal(saved.batchId,"observed-round");assert.deepEqual(saved.partialForfeits,["exact-signed-forfeit"]);
      assert.equal(saved.withdrawalObservation?.confirmed,true);assert.equal(saved.withdrawalObservation?.txid,commitment.id);assert.deepEqual(await reopened.getLockedVtxoOutpoints(),[]);
    }finally{await reopened[Symbol.asyncDispose]();}
  }
  for(const changed of [{commitmentTransactionId:"ff".repeat(32)},{registerProofMessage:original.registerProofMessage+" "},{proofInputs:[{txid:"dd".repeat(32),vout:0}]}]){
    await native.clear();await repository.saveBatchRegistration(original);
    beforeObservation=()=>native.saveBatchRegistration({...original,...changed,batchId:"new-round",partialForfeits:["new-signature"]});
    assert.equal((await sdkWithdrawal(f.wallet,repository,bitcoin,proof.id))?.phase,"paused");
    const [saved]=await collectIntents(native);assert.equal(saved.withdrawalObservation,undefined);assert.equal(saved.batchId,"new-round");assert.deepEqual(saved.partialForfeits,["new-signature"]);
    assert.deepEqual(await native.getLockedVtxoOutpoints(),saved.proofInputs);
  }
  await native.clear();await repository.saveBatchRegistration(original);beforeObservation=async()=>{};
  const failed=new Proxy(repository,{get(target,name){if(name==="updateIntentObservation")return async()=>{throw new Error("fixture persistence unavailable");};const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;}});
  await assert.rejects(sdkWithdrawal(f.wallet,failed,bitcoin,proof.id),/persistence unavailable/);
  assert.equal((await collectIntents(native))[0].withdrawalObservation,undefined);assert.deepEqual(await native.getLockedVtxoOutpoints(),original.proofInputs);
});
