import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {tradeCryptoFixture,disputeCryptoFixture,ruleFixture} from "../../test/trade-fixture";
import {tradeActivity,tradeActivityBindings} from "../trade/activity";
import {checkpointTrade} from "../trade/model";
import {returnContributions,contributionRoles} from "../trade/terms";
import {earlyCancelFixture} from "../../test/early-cancel-fixture";
import {queueRecovery,recoveryRecord,acknowledgeRecovery,watchRecoveryRecords,saveDispatch,saveTradeObservation,saveRecovery} from "./recovery-store";
import {walletActivityReader,arkHistory} from "./activity";
import {TxType,type Wallet} from "@arkade-os/sdk";
import {financialPSBT} from "./psbt";

const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve!:()=>void;return {promise:new Promise<void>(done=>resolve=done),resolve:()=>resolve()};};
const settle=async()=>{for(let i=0;i<15;i++)await turn();};
for(const reverse of [false,true])for(const transient of [false,true])for(const stored of [false,true])
test(`failed trade metadata isolates healthy ${stored?"saved":"provider"} evidence: ${reverse?"last":"first"}, ${transient?"transient":"persistent"}`,async t=>{
 t.mock.timers.enable({apis:["setTimeout","Date"]});
 const account=crypto.randomUUID(),bad={id:"a".repeat(64),trade:"broken",inputs:[{txid:"b".repeat(64),vout:0,script:"51",spender:"c".repeat(64)}]},good={id:"d".repeat(64),trade:"healthy",inputs:[{txid:"e".repeat(64),vout:0,script:"52",spender:"f".repeat(64)}]};
 const saved=await queueRecovery(account,crypto.getRandomValues(new Uint8Array(32)),"trade:healthy",{kind:"trade",fixture:true});
 if(stored)await saveTradeObservation(account,saved.entity,saved.event.id,good.id);
 let failedReads=0,storage=0,provider=0,fail=true;
 const get=IDBObjectStore.prototype.get;t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,key:IDBValidKey){
  if(key==="trade:broken"&&fail){failedReads++;throw Error("One unreadable trade");}return get.call(this,key);
 });
 const history=arkHistory({getTransactionHistory:async()=>[]} as unknown as Wallet);
 const wallet={walletRepository:{async getVtxosForScriptPage(){storage++;return {items:[]};}},indexerProvider:{async getVtxos(){provider++;return {vtxos:[bad,good].map(spend=>({...spend.inputs[0],value:5000,isSpent:true,spentBy:spend.inputs[0].spender}))};}}} as any;
 const reader=walletActivityReader(account,history,()=>({operations:[]}),wallet),request={account,ids:[],tradeTxids:[bad.id,good.id],tradeSpends:reverse?[good,bad]:[bad,good]};
 try{
  await reader.read(request);await settle();
  assert.deepEqual((await reader.read(request)).observedTransactions,[{id:good.id}]);
  assert.deepEqual((await recoveryRecord(account,saved.entity))!.tradeObserved,[good.id]);
  assert.equal(provider,stored?0:1);assert.equal(storage,stored?0:1);
  if(transient)fail=false;
  for(const ms of [1000,2000,4000]){t.mock.timers.tick(ms);await settle();}
  const page=await reader.read(request);
  assert.equal(page.observedTransactions!.some(row=>row.id===bad.id),transient);
  assert.equal(failedReads,transient?1:4);assert.equal(provider,(stored?0:1)+(transient?1:0));
 }finally{reader.close();}
});
function pendingActivity(provider:()=>Promise<{vtxos:unknown[]}>,changed=()=>{}){
 const input={txid:"b".repeat(64),vout:0,script:"51",spender:"c".repeat(64)},id="a".repeat(64);
 const account=crypto.randomUUID();
 let storageReads=0,providerReads=0;
 const history=arkHistory({getTransactionHistory:async()=>[{key:{boardingTxid:"",commitmentTxid:"",arkTxid:"d".repeat(64)},type:TxType.TxReceived,amount:1234,createdAt:1000,settled:false}]} as unknown as Wallet);
 const wallet={walletRepository:{async getVtxosForScriptPage(){storageReads++;return {items:[]};}},indexerProvider:{async getVtxos(){providerReads++;return provider();}}} as unknown as Wallet;
 const reader=walletActivityReader(account,history,()=>({operations:[]}),wallet,changed);
 return {reader,wallet,input,id,account,request:{account,ids:[],tradeTxids:[id],tradeSpends:[{id,trade:"fixture-trade",inputs:[input]}]},counts:()=>({storageReads,providerReads})};
}
test("a late metadata read cannot overwrite a committed trade observation or update another account",async t=>{
 const entered=deferred(),ready=deferred();
 const f=pendingActivity(async()=>({vtxos:[]}),ready.resolve),other=pendingActivity(async()=>({vtxos:[]}));
 const entity="trade:fixture-trade",key=crypto.getRandomValues(new Uint8Array(32));
 const saved=await queueRecovery(f.account,key,entity,{kind:"trade",fixture:true});
 await queueRecovery(other.account,key,entity,{kind:"trade",fixture:true});
 let release:(()=>void)|undefined,first=true;
 const get=IDBObjectStore.prototype.get;
 t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,id:IDBValidKey){
  const result=get.call(this,id);
  if(first&&id===entity){
   first=false;
   Object.defineProperty(result,"onsuccess",{set(callback){
    result.addEventListener("success",()=>{release=()=>callback.call(result,new Event("success"));entered.resolve();});
   }});
  }
  return result;
 });
 try{
  await f.reader.read(f.request);await entered.promise;
  await saveTradeObservation(f.account,entity,saved.event.id,f.id);
  release!();await ready.promise;
  assert.deepEqual((await f.reader.read(f.request)).observedTransactions,[{id:f.id}]);
  assert.equal(f.counts().providerReads,0);
  await other.reader.read(other.request);await settle();
  assert.deepEqual((await other.reader.read(other.request)).observedTransactions,[]);
 }finally{f.reader.close();other.reader.close();key.fill(0);}
});
test("pending trade observation coalesces unchanged activity and never holds an ordinary row",async()=>{
 const entered=deferred(),gate=deferred(),f=pendingActivity(async()=>{entered.resolve();await gate.promise;return {vtxos:[]};});
 try{
  let delivered=false;const first=f.reader.read(f.request).then(page=>{delivered=true;return page;});
  await entered.promise;await turn();assert.equal(delivered,true,"available payments must not await the trade provider");
  assert.equal((await first).items[0].amount,1234);
  await Promise.all(Array.from({length:20},()=>f.reader.read(f.request)));
  assert.deepEqual(f.counts(),{storageReads:1,providerReads:1});gate.resolve();await turn();
  for(let i=0;i<20;i++)await f.reader.read(f.request);
  assert.deepEqual(f.counts(),{storageReads:1,providerReads:1},"empty observations retain backoff during unrelated activity");
 }finally{gate.resolve();f.reader.close();}
});
for(const failure of ["empty","failed"] as const)test(`pending trade ${failure} observations back off, retry and eventually publish`,async t=>{
 t.mock.timers.enable({apis:["setTimeout","Date"]});let calls=0,notices=0;
 const f=pendingActivity(async()=>{calls++;if(calls===1&&failure==="failed")throw Error("indexer unavailable");return {vtxos:calls<3?[]:[{...f.input,value:5000,isSpent:true,spentBy:f.input.spender}]};},()=>{notices++;});
 try{
  await f.reader.read(f.request);await settle();assert.equal(calls,1);
  for(let i=0;i<20;i++)await f.reader.read(f.request);assert.equal(calls,1);
  t.mock.timers.tick(999);await settle();assert.equal(calls,1);
  t.mock.timers.tick(1);await settle();assert.equal(calls,2);
  t.mock.timers.tick(1999);await settle();assert.equal(calls,2);
  t.mock.timers.tick(1);await settle();assert.equal(calls,3);assert.equal(notices,1);
  assert.deepEqual((await f.reader.read(f.request)).observedTransactions,[{id:f.id}]);
  t.mock.timers.tick(60000);await settle();assert.equal(calls,3);
 }finally{f.reader.close();}
});
test("new trade bindings and relevant SDK hints retain one follow-up without replaying unchanged reads",async t=>{
 const entered=deferred(),gate=deferred(),ready=deferred();let calls=0;
 const f=pendingActivity(async()=>{if(++calls===1){entered.resolve();await gate.promise;return {vtxos:[]};}return {vtxos:[{...f.input,value:5000,isSpent:true,spentBy:f.input.spender},{...secondInput,value:5000,isSpent:true,spentBy:secondInput.spender}]};},ready.resolve);
 const secondInput={...f.input,txid:"e".repeat(64),script:"52"},second={id:"f".repeat(64),trade:"second",inputs:[secondInput]},newer={...f.request,tradeTxids:[f.id,second.id],tradeSpends:[...f.request.tradeSpends,second]};
 try{
  await f.reader.read(f.request);await entered.promise;
  f.reader.tradeHint("unrelated");for(let i=0;i<20;i++)await f.reader.read(f.request);assert.equal(calls,1);
  await f.reader.read(newer);for(let i=0;i<20;i++)f.reader.tradeHint(f.input.script);
  gate.resolve();await ready.promise;await settle();
  assert.equal(calls,2);assert.deepEqual((await f.reader.read(newer)).observedTransactions,[{id:f.id},{id:second.id}]);
  assert.deepEqual(f.counts(),{storageReads:3,providerReads:2});
  t.diagnostic(JSON.stringify({fixture:"pending trade activity",unchangedReads:20,unchangedStorageReads:1,unchangedProviderReads:1,newBindingsDuringRead:1,providerReadsAfterFollowup:2}));
 }finally{gate.resolve();f.reader.close();}
});
test("explicit refresh wakes empty observations; close cancels retry and late old-account results",async t=>{
 t.mock.timers.enable({apis:["setTimeout","Date"]});const entered=deferred(),gate=deferred();let calls=0,notices=0;
 const f=pendingActivity(async()=>{if(++calls===2){entered.resolve();await gate.promise;}return {vtxos:calls<2?[]:[{...f.input,value:5000,isSpent:true,spentBy:f.input.spender}]};},()=>notices++);
 try{
  await f.reader.read(f.request);await settle();assert.equal(calls,1);
  await f.reader.read({...f.request,refresh:true});await entered.promise;f.reader.close();gate.resolve();await settle();
  t.mock.timers.tick(60000);await settle();assert.equal(calls,2);assert.equal(notices,0);
  await assert.rejects(f.reader.read(f.request),/session changed/);
  const replacement=pendingActivity(async()=>({vtxos:[]}));
  try{assert.deepEqual((await replacement.reader.read(replacement.request)).observedTransactions,[]);await settle();assert.equal(replacement.counts().providerReads,1);}finally{replacement.reader.close();}
 }finally{gate.resolve();f.reader.close();}
});
test("a stored exact outcome publishes while another trade's provider read is held",async()=>{
 const entered=deferred(),gate=deferred(),ready=deferred(),f=pendingActivity(async()=>{entered.resolve();await gate.promise;return {vtxos:[]};},ready.resolve);
 f.wallet.walletRepository.getVtxosForScriptPage=async(script:string)=>({items:script===f.input.script?[{address:"watched",vtxo:{...f.input,isSpent:true,spentBy:f.input.spender}}]:[]}) as any;
 const other={id:"e".repeat(64),trade:"other",inputs:[{...f.input,txid:"f".repeat(64),script:"52"}]};
 const request={...f.request,tradeTxids:[f.id,other.id],tradeSpends:[...f.request.tradeSpends,other]};
 try{await f.reader.read(request);await entered.promise;await ready.promise;assert.deepEqual((await f.reader.read(request)).observedTransactions,[{id:f.id}]);}
 finally{gate.resolve();f.reader.close();}
});
test("a new trade or another script's SDK event cannot reset an older empty-read deadline",async t=>{
 t.mock.timers.enable({apis:["setTimeout","Date"]});const f=pendingActivity(async()=>({vtxos:[]}));
 const second={id:"e".repeat(64),trade:"second",inputs:[{...f.input,txid:"f".repeat(64),script:"52"}]};
 try{
  await f.reader.read(f.request);await settle();t.mock.timers.tick(100);
  await f.reader.read({...f.request,tradeTxids:[f.id,second.id],tradeSpends:[...f.request.tradeSpends,second]});await settle();
  assert.deepEqual(f.counts(),{storageReads:2,providerReads:2},"the fresh trade reads only its own script");
  f.reader.tradeHint(second.inputs[0].script);await settle();assert.deepEqual(f.counts(),{storageReads:3,providerReads:3});
  t.mock.timers.tick(899);await settle();assert.equal(f.counts().providerReads,3);
  t.mock.timers.tick(1);await settle();assert.deepEqual(f.counts(),{storageReads:4,providerReads:4},"the original deadline still fires independently");
 }finally{f.reader.close();}
});
test("failed trade metadata reads retry without hiding ordinary rows",async t=>{
 t.mock.timers.enable({apis:["setTimeout","Date"]});const f=pendingActivity(async()=>({vtxos:[]}));let fail=true;
 const get=IDBObjectStore.prototype.get;t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,key:IDBValidKey){
  if(key==="trade:fixture-trade"&&fail){fail=false;throw Error("Metadata unavailable");}return get.call(this,key);
 });
 try{
  assert.equal((await f.reader.read(f.request)).items[0].amount,1234);await settle();assert.equal(f.counts().providerReads,0);
  t.mock.timers.tick(1000);await settle();assert.deepEqual(f.counts(),{storageReads:1,providerReads:1});
 }finally{f.reader.close();}
});
test("a failed display commit retries its verified outcome without another SDK scan",async t=>{
 t.mock.timers.enable({apis:["setTimeout","Date"]});const ready=deferred(),f=pendingActivity(async()=>({vtxos:[{...f.input,value:5000,isSpent:true,spentBy:f.input.spender}]}),ready.resolve);
 const saved=await queueRecovery(f.account,crypto.getRandomValues(new Uint8Array(32)),"trade:fixture-trade",{kind:"trade",fixture:true});
 const transaction=IDBDatabase.prototype.transaction;let fail=true;
 t.mock.method(IDBDatabase.prototype,"transaction",function(this:IDBDatabase,...args:Parameters<typeof transaction>){
  if(args[0]==="records"&&args[1]==="readwrite"&&fail){fail=false;throw Error("Display commit interrupted");}return transaction.apply(this,args);
 });
 try{
  await f.reader.read(f.request);await ready.promise;await settle();
  assert.deepEqual((await f.reader.read(f.request)).observedTransactions,[{id:f.id}]);assert.equal((await recoveryRecord(f.account,saved.entity))!.tradeObserved,undefined);
  t.mock.timers.tick(1000);await settle();assert.deepEqual((await recoveryRecord(f.account,saved.entity))!.tradeObserved,[f.id]);
  assert.deepEqual(f.counts(),{storageReads:1,providerReads:1});
 }finally{f.reader.close();}
});
test("independent display commits stay joined while a fresh trade arrives",async t=>{
 t.mock.timers.enable({apis:["setTimeout","Date"]});const providerEntered=deferred(),providerGate=deferred(),commitEntered=deferred();
 let release=()=>{},calls=0,fail=true,opens=0;
 const f=pendingActivity(async()=>{calls++;if(calls===1){providerEntered.resolve();await providerGate.promise;}return {vtxos:[f.input,other.inputs[0],fresh.inputs[0]].map(input=>({...input,value:5000,isSpent:true,spentBy:input.spender}))};});
 const other={id:"6".repeat(64),trade:"healthy",inputs:[{...f.input,txid:"e".repeat(64),script:"52"}]},fresh={id:"f".repeat(64),trade:"fresh",inputs:[{...f.input,txid:"1".repeat(64),script:"53"}]};
 const key=crypto.getRandomValues(new Uint8Array(32));
 const records=await Promise.all(["fixture-trade","healthy"].map(trade=>queueRecovery(f.account,key,`trade:${trade}`,{kind:"trade",fixture:true})));
 const get=IDBObjectStore.prototype.get;t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,key:IDBValidKey){
  if(this.transaction.mode==="readwrite"&&key===records[0].entity&&fail)throw Error("One failed display commit");return get.call(this,key);
 });
 const request={...f.request,tradeTxids:[f.id,other.id],tradeSpends:[...f.request.tradeSpends,other]};
 try{
  await f.reader.read(request);await providerEntered.promise;
  const open=indexedDB.open.bind(indexedDB);t.mock.method(indexedDB,"open",(...args:Parameters<typeof indexedDB.open>)=>{
   const req=open(...args);if(++opens===2)Object.defineProperty(req,"onsuccess",{set(callback){req.addEventListener("success",()=>{commitEntered.resolve();release=()=>callback.call(req,new Event("success"));});}});return req;
  });
  providerGate.resolve();await commitEntered.promise;
  const newer={...request,tradeTxids:[...request.tradeTxids,fresh.id],tradeSpends:[...request.tradeSpends,fresh]};
  assert.deepEqual((await f.reader.read(newer)).observedTransactions,[{id:f.id},{id:other.id}]);
  t.mock.timers.tick(1000);await settle();assert.equal(calls,1);assert.equal(opens,2,"a failed sibling cannot start retries over a still-running commit");
  fail=false;release();await settle();assert.equal(calls,2);
  assert.deepEqual((await recoveryRecord(f.account,records[1].entity))!.tradeObserved,[other.id]);
  t.mock.timers.tick(1000);await settle();assert.deepEqual((await recoveryRecord(f.account,records[0].entity))!.tradeObserved,[f.id]);
  assert.equal(calls,2,"the commit retry reuses its verified exact observation");
 }finally{providerGate.resolve();release();f.reader.close();}
});

for(const maker of ["buyer","seller"] as const)test(`trade activity uses exact net movement and SDK evidence: ${maker} maker`,async()=>{
 const f=await tradeCryptoFixture(maker);try{
  f.trade.state="completed";f.data.released=f.data.payout;f.trade.details=JSON.stringify(f.data);
  f.trade.event_at="2026-11-15T00:00:00Z";
  const txid=financialPSBT(f.data.payout!.signedArkTx).id;
  for(const role of ["buyer","seller"] as const){
   const actor=()=>f[`${role}Member`].actor;
   const pending=tradeActivity([f.trade],actor,[]).rows;
   assert.equal(pending.find(row=>row.kind==="Trade lock")!.amount,role==="buyer"?5000:105000);
   assert.equal(pending.find(row=>row.kind==="Trade")!.status,"submitted","coordinator state alone is insufficient");
   assert.equal(pending.find(row=>row.kind==="Trade")!.tradeStatus,"Trade outcome unverified");
   const rows=tradeActivity([JSON.parse(JSON.stringify(f.trade))],actor,[{id:txid}]).rows;
   assert.equal(rows.length,1);assert.equal(rows[0].net,role==="buyer"?100000-(maker==="buyer"?500:1000):-100000-(maker==="seller"?500:1000));
   assert.equal(rows[0].tradeStatus,role==="buyer"?"Bought Bitcoin · after fee":"Sold Bitcoin · after fee");
   assert.equal(rows[0].breakdown!.returned,5000-Number(role===maker?f.trade.maker_fee_sats:f.trade.taker_fee_sats));
   assert.equal(rows[0].createdAt,Date.parse(f.trade.event_at));
  }
  const unknown={...f.trade,details:JSON.stringify({...f.data,locks:[...f.data.locks,{role:"principal"}]})};
  const unsupported=tradeActivity([unknown],()=>f.buyerMember.actor,[{id:txid}]);
  assert.deepEqual(unsupported.rows,[]);assert.equal(unsupported.covered.size,0);
  const bindings=tradeActivityBindings([f.trade]);assert.ok(bindings.covered.has(txid));assert.equal(bindings.spends[0].inputs.length,2);
  assert.equal(tradeActivity([f.trade],()=>undefined,[{id:txid}]).covered.size,0,"another account cannot hide unrelated SDK rows");
  assert.equal(tradeActivity([f.trade],()=>undefined,[{id:txid}]).rows.length,0,"a replacement account sees none of the old account's trades");
 }finally{f.close();}
});

for(const maker of ["buyer","seller"] as const)test(`dispute returns unequal contributions exactly and preserves zero-award observations: ${maker}`,async()=>{
 const f=await disputeCryptoFixture(maker);try{
  f.data.locks.find(lock=>lock.role==="maker_bond")!.value=maker==="seller"?110000:10000;f.trade.maximum_sats="200000";f.trade.maximum_fiat_minor="20000";f.trade.maker_bond_sats="10000";
  await ruleFixture(f,returnContributions(maker),"either","seller");
  const txid=JSON.parse(f.data.ruling!.command.payload).bundles.seller.signedArkTx;
  f.data.released=JSON.parse(f.data.ruling!.command.payload).bundles.seller;f.trade.details=JSON.stringify(f.data);f.trade.state="resolved";
  for(const role of ["buyer","seller"] as const){
   const rows=tradeActivity([f.trade],()=>f[`${role}Member`].actor,[{id:financialPSBT(txid).id}]).rows;
   assert.equal(rows.length,1);assert.equal(rows[0].net,0);assert.equal(rows[0].breakdown!.returned,role===maker?10000:5000);
   assert.equal(rows[0].tradeStatus,"Dispute settled");
  }
  await ruleFixture(f,contributionRoles.map(role=>({role,buyerBps:0,sellerBps:10000,arbiterBps:0})),"either","seller");
  f.data.released=JSON.parse(f.data.ruling!.command.payload).bundles.seller;f.trade.details=JSON.stringify(f.data);
  const id=financialPSBT(f.data.released!.signedArkTx).id,actor=()=>f.buyerMember.actor;
  assert.ok(tradeActivity([f.trade],actor,[]).rows.some(row=>row.kind==="Trade lock"));
  const settled=tradeActivity([checkpointTrade(f.trade)],actor,[{id}]).rows;
  assert.equal(settled.length,1);assert.equal(settled[0].breakdown!.payout,0);assert.equal(settled[0].net,-(maker==="buyer"?10000:5000));
 }finally{f.close();}
});

for(const maker of ["buyer","seller"] as const)test(`partial cancellation retains only unreturned locks and exact penalties: ${maker}`,async()=>{
 const f=await earlyCancelFixture(maker,"seller",true);
 try{
  const d=JSON.parse(f.cancelled.details!),sellerID=financialPSBT(d.earlyCancellation.returns[f.sellerMember.actor].payout.signedArkTx).id;
  const seller=tradeActivity([f.cancelled],()=>f.sellerMember.actor,[{id:sellerID}]).rows;
  assert.equal(seller.some(row=>row.kind==="Trade lock"),false);assert.equal(seller[0].net,-5000);assert.equal(seller[0].breakdown!.returned,0);assert.equal(seller[0].breakdown!.penalty,5000);
  assert.equal(seller[0].tradeStatus,"Penalty paid");
  const buyer=tradeActivity([f.cancelled],()=>f.buyerMember.actor,[{id:sellerID}]).rows;
  assert.equal(buyer.find(row=>row.kind==="Trade lock")!.amount,5000);
  assert.equal(buyer.find(row=>row.kind==="Trade")!.net,2500,"observed compensation is not held behind the other return");
  const proposal=f.proposal(f.cancelled,"buyer"),returned=await f.approve(f.cancelled,"buyer",proposal),buyerID=financialPSBT(proposal.signedArkTx).id;
  const pending=tradeActivity([returned],()=>f.buyerMember.actor,[{id:buyerID}]).rows;
  assert.equal(pending.length,1);assert.equal(pending[0].net,0);assert.equal(pending[0].status,"submitted");
  assert.equal(pending[0].tradeStatus,"Return observed. Waiting for compensation.");
  assert.equal(pending[0].breakdown!.payout,5000);
  assert.deepEqual(pending[0].breakdown!.compensation,{amount:2500,received:false});
  const final=tradeActivity([returned],()=>f.buyerMember.actor,[{id:sellerID},{id:buyerID}]).rows;
  assert.deepEqual(final[0].breakdown!.compensation,{amount:2500,received:true});
  assert.equal(final[0].tradeStatus,"Compensation received");
  assert.equal(final.length,1);assert.equal(final[0].net,2500);assert.equal(final[0].breakdown!.returned,5000);assert.equal(final[0].breakdown!.penalty,0);
 }finally{f.close();}
});
test("zero-award completion uses exact stored SDK spends, scoped by script with no provider lookup",async()=>{
 const id="a".repeat(64),input={txid:"b".repeat(64),vout:0,script:"51",spender:"c".repeat(64)};
 let reads=0,historyReads=0;
 const wallet={walletRepository:{async getVtxosForScriptPage(script:string){reads++;assert.equal(script,"51");return {items:[{address:"watched",vtxo:{txid:input.txid,vout:0,script:input.script,isSpent:true,spentBy:input.spender}}],nextCursor:undefined};}}} as unknown as Wallet;
 const history=arkHistory({async getTransactionHistory(){historyReads++;return [];}} as unknown as Wallet);
 const ready=deferred(),reader=walletActivityReader(crypto.randomUUID(),history,()=>({operations:[]}),wallet,ready.resolve);
 try{
  const request={account:"display",ids:[],tradeTxids:[id],tradeSpends:[{id,trade:"fixture-trade",inputs:[input,input]}]};
  await reader.read(request);await ready.promise;const page=await reader.read(request);
  assert.deepEqual(page.observedTransactions,[{id}]);assert.equal(reads,1);assert.equal(historyReads,1);
  const conflict=await reader.read({account:"display",ids:[],tradeTxids:[id],tradeSpends:[{id,trade:"fixture-trade",inputs:[{...input,spender:"d".repeat(64)}]}]});assert.deepEqual(conflict.observedTransactions,[]);
 }finally{reader.close();}
});

test("unsupported retained allocation cannot hide known locked contributions",async()=>{
 const f=await disputeCryptoFixture("buyer");try{
  f.data.released=f.approved;f.data.allocation=[];f.trade.details=JSON.stringify(f.data);
  const id=financialPSBT(f.approved.signedArkTx).id;
  const rows=tradeActivity([f.trade],()=>f.buyerMember.actor,[{id}]).rows;
  assert.equal(rows.find(row=>row.kind==="Trade lock")?.amount,5000);assert.equal(rows.some(row=>row.status==="completed"),false);
 }finally{f.close();}
});


test("offline zero-award observations batch through SDK and persist without replacing recovery bytes",async()=>{
 const account=crypto.randomUUID(),key=crypto.getRandomValues(new Uint8Array(32)),trades=[crypto.randomUUID(),crypto.randomUUID()];
 const records=await Promise.all(trades.map(id=>queueRecovery(account,key,`trade:${id}`,{kind:"trade",member:{id}})));
 const inputs=trades.map((_,i)=>({txid:String(i+1).repeat(64),vout:0,script:String(i+3).repeat(64),spender:String(i+5).repeat(64)}));
 const spends=trades.map((trade,i)=>({trade,id:String(i+7).repeat(64),inputs:[inputs[i]]}));
 let providerReads=0,storageReads=0;
 const wallet={walletRepository:{async getVtxosForScriptPage(){storageReads++;return {items:[]};}},indexerProvider:{async getVtxos(options:{scripts:string[]}){
  providerReads++;assert.equal(options.scripts.length,2);return {vtxos:inputs.map(input=>({...input,value:5000,isSpent:true,spentBy:input.spender}))};
 }}} as unknown as Wallet;
 const history=arkHistory({getTransactionHistory:async()=>[]} as unknown as Wallet);
 const request={account,ids:[],tradeTxids:spends.map(spend=>spend.id),tradeSpends:spends};
 const reader=walletActivityReader(account,history,()=>({operations:[]}),wallet);
 const committed=new Set<string>();let finish!:()=>void;const durable=new Promise<void>(resolve=>{finish=resolve;});
 const stop=watchRecoveryRecords(account,row=>{if(row.tradeObserved?.length){committed.add(row.entity);if(committed.size===2)finish();}});
 try{
  await reader.read(request);await durable;
  const first=await reader.read(request);assert.equal(first.observedTransactions!.length,2);assert.equal(providerReads,1,"one shared request covers both trades");
  await reader.read(request);assert.equal(providerReads,1);assert.equal(storageReads,2,"verified display metadata skips unchanged SDK storage too");
  for(let i=0;i<records.length;i++){
   const saved=await recoveryRecord(account,records[i].entity);assert.equal(saved!.event.id,records[i].event.id);assert.equal(saved!.pending,records[i].pending);assert.deepEqual(saved!.tradeObserved,[spends[i].id]);
  }
  reader.close();const ready=deferred(),reopened=walletActivityReader(account,history,()=>({operations:[]}),wallet,ready.resolve);
  try{await reopened.read(request);await ready.promise;assert.equal((await reopened.read(request)).observedTransactions!.length,2);assert.equal(providerReads,1,"reload reads the retained observation, not the provider");}finally{reopened.close();}
 }finally{reader.close();stop();}
});
test("trade display metadata merges concurrent updates and refuses stale recovery heads",async()=>{
 const account=crypto.randomUUID(),key=crypto.getRandomValues(new Uint8Array(32)),entity=`trade:${crypto.randomUUID()}`,id="f".repeat(64);
 const first=await queueRecovery(account,key,entity,{kind:"trade",fixture:"first"});
 await Promise.all([saveTradeObservation(account,entity,first.event.id,id),saveDispatch(account,entity,first.event.id,{state:"attempted"})]);
 await saveRecovery(account,{...first});
 const exact=await recoveryRecord(account,entity);assert.deepEqual(exact!.tradeObserved,[id]);assert.equal(exact!.dispatch?.state,"attempted");assert.equal(exact!.event.id,first.event.id);
 await acknowledgeRecovery(account,entity,first.event.id);
 const next=await queueRecovery(account,key,entity,{kind:"trade",fixture:"new head"});
 await assert.rejects(saveTradeObservation(account,entity,first.event.id,"e".repeat(64)),/display status/);
 assert.equal((await recoveryRecord(account,entity))!.event.id,next.event.id);
});
