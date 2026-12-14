import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {getSwapLockedOutpoints} from "@arkade-os/swap";
import {swapClientFixture} from "../../test/swap-client-fixture";
import {fixtureHtlcVersion} from "../../test/swap-record";

for(const phase of ["prepared","submit_attempted"])
test(`public swap client persists ${phase} before disclosure`,async t=>{
 const f=await swapClientFixture(t,phase);await f.start();
 assert.equal(f.sdk.calls.submit.length,0);assert.equal(f.sdk.calls.finalize.length,0);
});
for(const lost of ["lost submit","lost finalize","submitted","finalize_prepared","finalize_attempted","finalized"])
test(`public swap client resumes the same claim after ${lost}`,async t=>{
 const f=await swapClientFixture(t,lost);await f.start();
 assert.equal(f.sdk.calls.submit.length,1);
 const saved=structuredClone((await f.record()).attempts![0].transaction);
 await f.reopen();await f.poll();
 assert.equal(f.sdk.calls.submit.length,1);
 const current=(await f.record()).attempts![0].transaction;
 assert.equal(current.id,saved.id);assert.equal(current.signedArkTx,saved.signedArkTx);
});
test("manual client restoration does not resume effects before admission",async t=>{
 const f=await swapClientFixture(t);assert.equal(f.sdk.calls.submit.length,0);await f.start();assert.equal(f.sdk.calls.submit.length,1);
});
test("unresolved inputs stay excluded and malformed bindings fail closed",async t=>{
 const f=await swapClientFixture(t,"lost submit");await f.start();
 assert.ok((await getSwapLockedOutpoints(f.store)).length);
 const record=await f.record();record.attempts![0].inputs=[];await f.store.saveSwapRecord(record);
 await assert.rejects(getSwapLockedOutpoints(f.store));
});

for(const interruption of ["lost submit","lost finalize","prepared","submit_attempted","submitted","finalize_prepared","finalize_attempted","finalized","empty pending"])
test(`public client funding retains exact consent and exclusions after ${interruption}`,async t=>{
 const f=await swapClientFixture(t,interruption==="empty pending"?"lost submit":interruption);
 const {ArkAddress}=await import("@arkade-os/sdk");const {hex}=await import("../protocol");
 const address=await f.wallet.getAddress();
 f.setCoins([{...f.coins[0],txid:"dd".repeat(32),script:hex(ArkAddress.decode(address).pkScript),value:50000,contractScript:hex(ArkAddress.decode(address).pkScript)}]);
 await f.wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});
 await f.start();
 const {fixtureInvoice}=await import("../../test/lightning-fixture");
 const quote=await f.client.quote({to:fixtureInvoice("ef".repeat(32),1000)});
 assert.equal(f.sdk.calls.submit.length,0,"quoting never funds");
 assert.equal(quote.take.amount,1000n);assert.equal(quote.give.amount,1100n);
 await assert.rejects(f.client.accept(quote),error=>{const e=error as Error;assert.match(e.message,/fixture (lost|storage)/);return true;});
 assert.equal(f.sdk.calls.submit.length,["prepared","submit_attempted"].includes(interruption)?0:1);
 if(interruption==="empty pending")f.sdk.pending.clear();
 const record=await f.record(quote.id);
 assert.ok(record.attempts?.length||interruption==="prepared");
 const before=f.sdk.calls.submit.length;
 await f.reopen();await f.poll();
 if(!["prepared","submit_attempted"].includes(interruption))assert.equal(f.sdk.calls.submit.length,before,"resumption never replaces uncertain funding");
 if(interruption==="empty pending"){
  assert.ok((await getSwapLockedOutpoints(f.store)).some(p=>p.txid==="dd".repeat(32)));
  assert.equal(f.sdk.calls.finalize.length,0);
 }
});

test("completion updates can read the committed SDK record",async t=>{
 const f=await swapClientFixture(t);const reads:Promise<string>[]=[];
 const off=f.client.onUpdate(({outcome})=>{if(outcome==="claimed")reads.push(f.record().then(record=>record.state));});
 await f.start();f.setIndexed();await f.poll();off();
 assert.ok(reads.length);assert.deepEqual(await Promise.all(reads),["settled"]);
});
test("fresh HD storage restores exact attempts and owned descriptor watermarks",async t=>{
 const f=await swapClientFixture(t,"lost submit",true);await f.start();const original=await f.record(),identity=f.wallet.identity;
 await f.reopen();assert.notEqual(f.wallet.identity,identity);
 assert.equal(f.sdk.calls.submit.length,1);assert.equal(f.sdk.calls.finalize.length,1);
 const descriptor=await f.wallet.getNextSigningDescriptor();
 assert.notEqual(descriptor,(original.profile.signer as {signingDescriptor:string}).signingDescriptor);
 assert.notEqual(descriptor,original.ownedContracts![0].descriptor);
});
test("changed terms and unavailable evidence cannot prepare a replacement claim",async t=>{
 const f=await swapClientFixture(t,"lost submit");await f.start();f.sdk.pending.clear();f.setAvailable(false);
 await assert.rejects(f.reopen(),/indexer unavailable/);assert.equal(f.sdk.calls.submit.length,1);assert.equal(f.sdk.calls.finalize.length,0);
 f.setAvailable(true);const stored=await f.record();stored.profile.expectedAmount=999;await f.store.saveSwapRecord(stored);
 await f.reopen();await f.poll();assert.equal(f.sdk.calls.submit.length,1);assert.equal(f.sdk.calls.finalize.length,0);
});
test("uncertain claim observation leaves the wallet effect lock available",async t=>{
 const f=await swapClientFixture(t,"lost finalize");await f.start();const attempt=(await f.record()).attempts![0];
 let entered!:()=>void,release!:()=>void;const waiting=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
 const read=f.indexer.getVtxos.bind(f.indexer);
 t.mock.method(f.indexer,"getVtxos",async (options:Parameters<typeof read>[0])=>{if(options?.outpoints?.some(p=>p.txid===attempt.transaction.id)){entered();await held;}return read(options);});
 const checking=f.poll();try{await waiting;assert.equal(f.wallet.isTransactionBusy(),false);let foreground=0;await f.wallet.withTransactionLock(async()=>{foreground++;});assert.equal(foreground,1);}finally{release();await checking;}
 assert.equal(f.sdk.calls.submit.length,1);
});
for(const lost of [undefined,"lost submit","lost finalize","finalized"])
test(`current client refunds with Bitcoin maturity and exact recovery: ${lost??"normal"}`,async t=>{
 const f=await swapClientFixture(t);const {ArkAddress,ArkadeContractHandler}=await import("@arkade-os/sdk"),{hex}=await import("../protocol"),{fixtureInvoice}=await import("../../test/lightning-fixture");
 const address=await f.wallet.getAddress();f.setCoins([{...f.coins[0],txid:"dd".repeat(32),script:hex(ArkAddress.decode(address).pkScript),value:50000,contractScript:hex(ArkAddress.decode(address).pkScript)}]);
 await f.wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});await f.start();
 const quote=await f.client.quote({to:fixtureInvoice("ef".repeat(32),1000)});await f.client.accept(quote);
 assert.equal(f.maturityReads,0);assert.equal(f.sdk.calls.submit.length,1);
 let record=await f.record(quote.id);const contract=ArkadeContractHandler.createScript(record.lockupParams!);
 assert.equal(record.contractVersion,fixtureHtlcVersion);
 assert.equal(contract.args.minClaimSat,quote.give.amount);
 assert.equal(contract.args.refundLocktime,BigInt(record.refundLocktime));
 assert.equal(hex(contract.pkScript),record.lockupPkScript);
 f.setCoins([...f.coins,{...f.coins[0],txid:record.fundingTxid!,vout:0,value:1100,script:hex(contract.pkScript),contractScript:hex(contract.pkScript),tapTree:contract.encode()}]);
 f.setIndexed();f.setTime(record.refundLocktime+1);f.maturity(record.refundLocktime);
 await f.poll();assert.equal(f.sdk.calls.submit.length,1,"equal Bitcoin MTP is not mature");
 if(lost)f.interrupt(lost);f.maturity(record.refundLocktime+1);await f.poll();
 if(lost)await f.reopen();await f.poll();
 assert.equal(f.sdk.calls.submit.length,2);assert.equal(f.sdk.calls.finalize.length,2);
 record=await f.record(quote.id);assert.ok(record.attempts?.some(a=>a.kind==="refund"));
 await f.reopen();await f.poll();assert.equal(f.sdk.calls.submit.length,2);
});

for (const phase of ["prepared", "submitted", "finalize_prepared"]) {
 test(`restored ${phase} backup observes the original claim without redisclosing`, async t => {
  const f = await swapClientFixture(t, "lost finalize");
  let backup: import("@arkade-os/swap").CorridorSwapRecord | undefined;
  const save = f.store.saveSwapRecord.bind(f.store);
  t.mock.method(f.store, "saveSwapRecord", async (record: import("@arkade-os/swap").SwapRecord) => {
   await save(record);
   if (record.family === "rfq" && record.attempts?.[0].transaction.phase === phase) backup = structuredClone(record);
  });
  await f.start();
  assert.ok(backup);
  await f.reopen([{...backup, recovery:"backup"}]);
  await f.poll();
  assert.equal(f.sdk.calls.submit.length, 1);
  assert.equal(f.sdk.calls.finalize.length, 1);
  assert.ok((await getSwapLockedOutpoints(f.store)).length);
  f.setIndexed();
  await f.poll();
  assert.equal((await f.record()).attempts![0].transaction.phase, "observed");
  assert.equal(f.sdk.calls.submit.length, 1);
 });
}

test("a terms-only restored record cannot create an unknown claim", async t => {
 const f = await swapClientFixture(t);
 await f.reopen([{...await f.record(), recovery:"backup"}]);
 assert.equal(f.sdk.calls.submit.length, 0);
 assert.equal(f.sdk.calls.finalize.length, 0);
});

test("first disclosure rechecks the claim deadline after eligibility reads", async t => {
 const f = await swapClientFixture(t);
 const read = f.indexer.getVtxos.bind(f.indexer);
 t.mock.method(f.indexer, "getVtxos", async (options:Parameters<typeof read>[0]) => {
  const result = await read(options);
  if (options?.outpoints) f.expire();
  return result;
 });
 await f.start();
 assert.equal(f.sdk.calls.submit.length, 0);
});

test("a competing lockup spend cannot replace the saved claim", async t => {
 const f = await swapClientFixture(t, "lost submit");
 await f.start();
 f.sdk.pending.clear();
 f.setCoins(f.coins.map(coin => ({...coin, isSpent:true, spentBy:"ff".repeat(32)})));
 await f.reopen();
 await f.poll();
 assert.equal(f.sdk.calls.submit.length, 1);
 assert.equal(f.sdk.calls.finalize.length, 0);
 assert.ok((await getSwapLockedOutpoints(f.store)).length);
});

test("partial claim coverage survives a new client and signer", async t => {
 const f = await swapClientFixture(t);
 await f.start();
 await f.reopen();
 await f.poll();
 assert.equal(f.sdk.calls.submit.length, 1);
 f.setIndexed();
 f.setCoins([...f.coins, {...f.coins[0], txid:"cd".repeat(32), value:500}]);
 await f.poll();
 assert.equal(f.sdk.calls.submit.length, 2);
 const attempts = (await f.record()).attempts!;
 assert.equal(attempts[1].inputs.length, 1);
 assert.equal(attempts[1].inputs[0].value, 500);
});

test("backup import never rewinds exact local work or clears a conflict", async t => {
 const {restoreSwapRecord} = await import("@arkade-os/swap");
 const f = await swapClientFixture(t, "lost submit");
 await f.start();
 const older = structuredClone(await f.record());
 await restoreSwapRecord(f.store, older);
 await f.poll();
 const newer = structuredClone(await f.record());
 assert.equal(newer.attempts![0].transaction.phase, "finalized");
 await restoreSwapRecord(f.store, older);
 assert.deepEqual((await f.record()).attempts, newer.attempts);
 const conflict = structuredClone(older);
 conflict.attempts![0].binding = "changed";
 await assert.rejects(restoreSwapRecord(f.store, conflict), /conflict/);
 assert.equal((await f.record()).recovery, "conflict");
 await f.reopen();
 assert.equal(f.sdk.calls.submit.length, 1);
 assert.equal(f.sdk.calls.finalize.length, 1);
 assert.ok((await getSwapLockedOutpoints(f.store)).length);
});

for(const source of ["local","incoming","fresh"] as const)
test(`a ${source} conflict survives newer backup phases, fresh signers and reservation reload`,async t=>{
 const {restoreSwapRecord,IndexedDbAssetSwapRepository}=await import("@arkade-os/swap");
 const f=await swapClientFixture(t,"lost submit",true);await f.start();
 const original=structuredClone(await f.record()),backup={...structuredClone(original),state:"settled" as const,
  ...(source!=="local"?{recovery:"conflict" as const}:{})};
 backup.attempts![0].transaction.phase="observed";
 const name=`restore-conflict-${crypto.randomUUID()}`;
 let store=new IndexedDbAssetSwapRepository(name);
 try{
  if(source!=="fresh")await store.saveSwapRecord({...original,...(source==="local"?{recovery:"conflict" as const}:{})});
  await assert.rejects(restoreSwapRecord(store,backup),/conflict/);
  await store[Symbol.asyncDispose]();store=new IndexedDbAssetSwapRepository(name);
  const saved=await store.getSwapRecord(original.id);
  assert.equal(saved?.family,"rfq");if(saved?.family!=="rfq")throw new Error("missing restored swap");
  assert.equal(saved.recovery,"conflict");
  const points=original.attempts![0].inputs.map(({txid,vout})=>({txid,vout}));
  assert.deepEqual(new Set((await getSwapLockedOutpoints(store)).map(p=>JSON.stringify(p))),new Set(points.map(p=>JSON.stringify(p))),"even observed labels cannot resolve conflicting authority");
  assert.deepEqual(new Set((await getSwapLockedOutpoints(store,original.attempts![0].transaction.id)).map(p=>JSON.stringify(p))),new Set(points.map(p=>JSON.stringify(p))),"an except ID cannot authorize conflicted work");
  const before={submit:f.sdk.calls.submit.length,finalize:f.sdk.calls.finalize.length};
  await f.reopen([saved]);await f.poll();
  assert.deepEqual({submit:f.sdk.calls.submit.length,finalize:f.sdk.calls.finalize.length},before);
  assert.equal((await f.record()).recovery,"conflict");
 }finally{await store[Symbol.asyncDispose]();}
});

test("conflicting signed variants and input bindings survive repeated merges exactly once",async t=>{
 const {restoreSwapRecord}=await import("@arkade-os/swap");
 const f=await swapClientFixture(t,"lost submit");await f.start();
 const original=structuredClone(await f.record()),backup=structuredClone(original);
 backup.attempts![0].binding="another-binding";
 backup.attempts![0].inputs[0].txid="ef".repeat(32);
 backup.attempts![0].transaction.phase="observed";
 for(let i=0;i<3;i++)await assert.rejects(restoreSwapRecord(f.store,backup),/conflict/);
 const saved=await f.record();assert.equal(saved.recovery,"conflict");assert.equal(saved.attempts?.length,2);
 assert.deepEqual(saved.attempts,[original.attempts![0],backup.attempts![0]]);
 assert.deepEqual(new Set((await getSwapLockedOutpoints(f.store)).map(p=>p.txid)),new Set([original.attempts![0].inputs[0].txid,"ef".repeat(32)]));
});

test("client disposal fences first disclosure after marker persistence", async t => {
 const f = await swapClientFixture(t);
 const save = f.store.saveSwapRecord.bind(f.store);
 const intervals = t.mock.method(globalThis, "setInterval");
 let disposal: Promise<void> | undefined;
 t.mock.method(f.store, "saveSwapRecord", async (record: import("@arkade-os/swap").SwapRecord) => {
  await save(record);
  if (record.family === "rfq" && record.attempts?.[0].transaction.phase === "submit_attempted") {
   disposal ??= f.client[Symbol.asyncDispose]();
  }
 });
 await f.start();
 await disposal;
 assert.ok(disposal, "the fixture disposed the client during the first pass");
 assert.equal(intervals.mock.calls.filter(call => call.arguments[1] === 5_000).length, 0,
  "the disposing client does not rearm its lapse timer after the first pass");
 intervals.mock.restore();
 assert.equal(f.sdk.calls.submit.length, 0);
 assert.equal((await f.record()).attempts![0].transaction.phase, "prepared");
 await f.reopen();
 assert.equal(f.sdk.calls.submit.length, 1);
});

test("a send backup missing original input bindings refuses conflicting selection", async t => {
 const {fixtureSwap} = await import("../../test/swap-record");
 const f = await swapClientFixture(t);
 await f.store.saveSwapRecord(fixtureSwap("lightning_send", "missing-inputs", "pending", {recovery:"backup"}));
 await assert.rejects(getSwapLockedOutpoints(f.store), /exact attempt/);
});

for(const backend of ["memory","indexeddb"] as const)
test(`completed ${backend} swaps retain conflicting and malformed attempt reservations across reopen`,async()=>{
 const {InMemoryAssetSwapRepository,IndexedDbAssetSwapRepository,restoreSwapRecord,toAtomicDecimal}=await import("@arkade-os/swap");
 const {fixtureSwap}=await import("../../test/swap-record");
 const name=`swap-conflicts-${crypto.randomUUID()}`;
 let store=backend==="memory"?new InMemoryAssetSwapRepository():new IndexedDbAssetSwapRepository(name);
 const point={txid:"ab".repeat(32),vout:0};
 for(const state of ["settled","refunded","failed"] as const){
  const local=fixtureSwap("lightning_send",state,state);
  await store.saveSwapRecord(local);
  const backup={...local,give:{...local.give,amount:toAtomicDecimal(1200n)},state:"pending" as const,
   attempts:[{kind:"fund" as const,binding:"binding",inputs:[{...point,value:1000,recoverable:false}],checkpointTapscript:"script",
    transaction:{id:"cd".repeat(32),phase:"submit_attempted" as const,signedArkTx:"retained",checkpointTxs:[]}}]};
  await assert.rejects(restoreSwapRecord(store,backup),/conflict/);
  const saved=await store.getSwapRecord(local.id);
  assert.equal(saved?.family==="rfq"&&saved.state,state);
  assert.equal(saved?.family==="rfq"&&saved.recovery,"conflict");
 }
 await store[Symbol.asyncDispose]();
 if(backend==="indexeddb")store=new IndexedDbAssetSwapRepository(name);
 assert.deepEqual(await getSwapLockedOutpoints(store),[point,point,point]);
 const saved=await store.getSwapRecord("settled");assert.equal(saved?.family,"rfq");
 if(saved?.family!=="rfq")throw new Error("missing test record");
 const broken=structuredClone(saved);broken.attempts![0].inputs=[];
 await store.saveSwapRecord(broken);await assert.rejects(getSwapLockedOutpoints(store),/conflict/);
 await store.saveSwapRecord(saved);
 for(const id of ["settled","refunded","failed"])await store.removeSwapRecord(id);
 assert.deepEqual(await getSwapLockedOutpoints(store),[]);
 await store[Symbol.asyncDispose]();
});

test("reservation index admits pre-existing completed rows with unresolved attempts without rescanning history",async t=>{
 const {IndexedDbAssetSwapRepository}=await import("@arkade-os/swap");
 const {fixtureSwap}=await import("../../test/swap-record");
 const name=`swap-index-${crypto.randomUUID()}`,point={txid:"ab".repeat(32),vout:0};
 const db=await new Promise<IDBDatabase>((resolve,reject)=>{
  const request=indexedDB.open(name,5);
  request.onupgradeneeded=()=>request.result.createObjectStore("swapRecords",{keyPath:"id"});
  request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
 });
 const record=fixtureSwap("lightning_receive","uncertain","settled",{attempts:[{kind:"claim",binding:"binding",inputs:[{...point,value:1000,recoverable:false}],checkpointTapscript:"script",
  transaction:{id:"cd".repeat(32),phase:"submit_attempted",signedArkTx:"retained",checkpointTxs:[]}}]});
 await new Promise<void>((resolve,reject)=>{
  const tx=db.transaction("swapRecords","readwrite"),store=tx.objectStore("swapRecords");
  for(let i=0;i<1000;i++)store.put(fixtureSwap("lightning_receive",String(i).padStart(5,"0"),"settled",{profile:{signedMaterial:"x".repeat(16384)}}));
  store.put(record);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);
 });db.close();
 let store=new IndexedDbAssetSwapRepository(name);
 assert.deepEqual(await getSwapLockedOutpoints(store),[point],"schema upgrade indexes existing exact work, even when labelled settled");
 assert.deepEqual(await store.getSwapRecord(record.id),record,"schema metadata does not change backup/consent bytes");
 await store[Symbol.asyncDispose]();store=new IndexedDbAssetSwapRepository(name);
 let fullPages=0,reservationPages=0,records=0,bytes=0;
 const full=store.getSwapRecordsPage.bind(store),reserved=store.getReservedSwapRecordsPage.bind(store);
 t.mock.method(store,"getSwapRecordsPage",async (page:import("@arkade-os/sdk").PageRequest)=>{fullPages++;return full(page);});
 t.mock.method(store,"getReservedSwapRecordsPage",async (page:import("@arkade-os/sdk").PageRequest)=>{
  const result=await reserved(page);reservationPages++;records+=result.items.length;bytes+=JSON.stringify(result.items).length;return result;
 });
 const start=performance.now();
 assert.deepEqual(await getSwapLockedOutpoints(store),[point]);assert.deepEqual(await getSwapLockedOutpoints(store),[point]);
 assert.equal(fullPages,0);assert.equal(records,2);assert.equal(reservationPages,2);
 t.diagnostic(JSON.stringify({fixture:"two reservation checks among 1001 signed rows",fullPages,reservationPages,records,localJSONBytes:bytes,elapsedMs:performance.now()-start,live:false}));
 const complete={...record,attempts:record.attempts!.map(a=>({...a,transaction:{...a.transaction,phase:"observed" as const}}))};
 await store.saveSwapRecord(complete);assert.deepEqual(await getSwapLockedOutpoints(store),[]);
 await store[Symbol.asyncDispose]();
});

test("RFQ-only client starts without waiting for unrelated offer history; stored history remains queryable",async t=>{
 const f=await swapClientFixture(t);
 await f.client[Symbol.asyncDispose]();
 const {createSwapClient}=await import("@arkade-os/swap");
 let historyReads=0;
 t.mock.method(f.wallet,"getTransactionHistory",async()=>{historyReads++;throw new Error("unrelated offer history held/unavailable");});
 const client=createSwapClient({wallet:f.wallet,repository:f.store,restoreFamilies:["rfq"],policy:{drive:"manual"}});
 try{
  await client.ready;
  assert.equal(historyReads,0);
  assert.equal(f.sdk.calls.submit.length,0,"manual restoration remains observational");
  assert.ok((await client.swaps({family:"rfq"})).length);
  assert.deepEqual(await f.store.getSwapRecord(f.swap.id),f.swap);
  await client.start();assert.equal(historyReads,0,"no unrelated offer watcher or history on start");
 }finally{await client[Symbol.asyncDispose]();}
});

test("a terminal conflict excludes its exact ordinary inputs while disjoint funds remain usable",async t=>{
 const f=await swapClientFixture(t),{ArkAddress}=await import("@arkade-os/sdk"),{hex}=await import("../protocol");
 const {fixtureSwap}=await import("../../test/swap-record"),{restoreSwapRecord,toAtomicDecimal}=await import("@arkade-os/swap");
 const address=await f.wallet.getAddress(),script=hex(ArkAddress.decode(address).pkScript);
 const blocked={...f.coins[0],txid:"dd".repeat(32),vout:0,script,contractScript:script,value:30000};
 const free={...blocked,txid:"ee".repeat(32),value:50000};f.setCoins([blocked,free]);
 const local=fixtureSwap("lightning_send","terminal-conflict","settled");await f.store.saveSwapRecord(local);
 const backup={...local,give:{...local.give,amount:toAtomicDecimal(1200n)},attempts:[{
  kind:"fund" as const,binding:"binding",inputs:[{txid:blocked.txid,vout:0,value:blocked.value,recoverable:false}],checkpointTapscript:"script",
  transaction:{id:"ab".repeat(32),phase:"submit_attempted" as const,signedArkTx:"saved exact request",checkpointTxs:[]},
 }]};
 await assert.rejects(restoreSwapRecord(f.store,backup),/conflict/);
 const eligible=await f.wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});
 assert.deepEqual(eligible.map(c=>c.txid),[free.txid]);
 await f.wallet.send({address,amount:1000});assert.equal(f.sdk.calls.submit.length,1);
 assert.deepEqual(await getSwapLockedOutpoints(f.store),[{txid:blocked.txid,vout:0}]);
});

test("fresh conflict restore reserves original funding inputs while a new signer can spend disjoint funds",async t=>{
 const f=await swapClientFixture(t,"lost submit",true);
 const {ArkAddress}=await import("@arkade-os/sdk"),{hex}=await import("../protocol");
 const {restoreSwapRecord,IndexedDbAssetSwapRepository}=await import("@arkade-os/swap"),{fixtureInvoice}=await import("../../test/lightning-fixture");
 const address=await f.wallet.getAddress(),script=hex(ArkAddress.decode(address).pkScript);
 f.setCoins([30000,50000].map((value,i)=>({...f.coins[0],value,txid:(i?"ee":"dd").repeat(32),vout:0,script,contractScript:script})));
 await f.wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});await f.start();
 const quote=await f.client.quote({to:fixtureInvoice("ef".repeat(32),1000)});
 await assert.rejects(f.client.accept(quote),/fixture lost submit/);
 const backup={...structuredClone(await f.record(quote.id)),recovery:"conflict" as const,state:"settled" as const};
 backup.attempts![0].transaction.phase="observed";
 const name=`funding-conflict-${crypto.randomUUID()}`;let store=new IndexedDbAssetSwapRepository(name);
 try{
  await assert.rejects(restoreSwapRecord(store,backup),/conflict/);
  await store[Symbol.asyncDispose]();store=new IndexedDbAssetSwapRepository(name);
  const saved=await store.getSwapRecord(quote.id);assert.ok(saved);
  const points=await getSwapLockedOutpoints(store);assert.ok(points.length);
  const before={submit:f.sdk.calls.submit.length,finalize:f.sdk.calls.finalize.length};
  await f.reopen([saved]);
  assert.deepEqual({submit:f.sdk.calls.submit.length,finalize:f.sdk.calls.finalize.length},before,"restore cannot replay conflict");
  const eligible=await f.wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});
  assert.ok(eligible.length);assert.ok(eligible.every(v=>!points.some(p=>p.txid===v.txid&&p.vout===v.vout)));
  await f.wallet.send({address,amount:1000});assert.equal(f.sdk.calls.submit.length,before.submit+1);
  assert.deepEqual(await getSwapLockedOutpoints(f.store),points);
 }finally{await store[Symbol.asyncDispose]();}
});

test("ordinary balance reads do not enumerate 1000 completed signed swaps",async t=>{
 const f=await swapClientFixture(t),{fixtureSwap}=await import("../../test/swap-record"),{arkSnapshot}=await import("./ark");
 for(let i=0;i<1000;i++)await f.store.saveSwapRecord(fixtureSwap("lightning_receive",String(i).padStart(5,"0"),"settled",{profile:{signedMaterial:"x".repeat(16384)}}));
 let fullPages=0,reservationPages=0,records=0,bytes=0;
 const full=f.store.getSwapRecordsPage.bind(f.store),reserved=f.store.getReservedSwapRecordsPage.bind(f.store);
 t.mock.method(f.store,"getSwapRecordsPage",async(page:import("@arkade-os/sdk").PageRequest)=>{fullPages++;return full(page);});
 t.mock.method(f.store,"getReservedSwapRecordsPage",async(page:import("@arkade-os/sdk").PageRequest)=>{
  const result=await reserved(page);reservationPages++;records+=result.items.length;bytes+=JSON.stringify(result.items).length;return result;
 });
 const start=performance.now();await arkSnapshot(f.wallet);
 assert.equal(fullPages,0);assert.equal(reservationPages,2);assert.equal(records,0);
 t.diagnostic(JSON.stringify({fixture:"balance reservation work with 1001 SDK swaps",fullPages,reservationPages,records,localJSONBytes:bytes,elapsedMs:performance.now()-start,live:false}));
});

test("Lightning funding retains parked 100-sat change through a lost finalize reply",async t=>{
 const f=await swapClientFixture(t,"lost finalize");
 const {ArkAddress,Transaction}=await import("@arkade-os/sdk"),{hex}=await import("../protocol");
 const address=ArkAddress.decode(await f.wallet.getAddress()),script=hex(address.pkScript);
 f.setCoins([{...f.coins[0],txid:"dd".repeat(32),value:1200,script,contractScript:script}]);
 await f.wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});
 await f.start();
 const {fixtureInvoice}=await import("../../test/lightning-fixture");
 const quote=await f.client.quote({to:fixtureInvoice("ef".repeat(32),1000)});
 await assert.rejects(f.client.accept(quote),/fixture lost finalize/);
 const saved=(await f.record(quote.id)).attempts![0].transaction;
 const change=Transaction.fromPSBT(Buffer.from(saved.signedArkTx,"base64")).getOutput(1);
 assert.equal(change.amount,100n);
 assert.equal(hex(change.script!),hex(address.subdustPkScript));
 const read=f.indexer.getVtxos.bind(f.indexer);
 t.mock.method(f.indexer,"getVtxos",async(options:Parameters<typeof read>[0])=>{
  const result=await read(options);
  return {...result,vtxos:result.vtxos.filter(coin=>coin.script!==hex(address.subdustPkScript))};
 });
 f.setIndexed();await f.reopen();await f.poll();
 assert.equal(f.sdk.calls.submit.length,1);
 assert.equal(f.sdk.calls.finalize.length,1);
 assert.equal((await f.record(quote.id)).attempts![0].transaction.phase,"observed");
});
