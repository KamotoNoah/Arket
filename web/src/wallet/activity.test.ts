import {walletSnapshotWriter} from "./storage";
import {toAtomicDecimal} from "@arkade-os/swap";
import type {WalletActivity} from "./activity";
import {activitySign,celebratable,markPaymentSeen,mergeActivityPage} from "./activity-presentation";
import {fixtureSwap} from "../../test/swap-record";
import {test} from "node:test";
import assert from "node:assert/strict";
import {ArkAddress,TxType,Transaction,type Wallet,type ArkTransaction} from "@arkade-os/sdk";
import {arkHistory,walletActivity,activityPage,walletActivityReader,observeWallet} from "./activity";
import type {FinancialOperation} from "./financial";
import "fake-indexeddb/auto";
import {emptyArkBalance} from "../../test/ark-fixture";
import {InMemoryAssetSwapRepository,type CorridorSwapRecord} from "@arkade-os/swap";
import {saveRecovery,saveDispatch,type SavedRecord} from "./recovery-store";
import {lightningAttemptStatus} from "./types";

test("activity signs distinguish settled payments and observed trade movements from plans or locked funds",()=>{
  const payment:WalletActivity={id:"transfer",amount:10000,direction:"in",status:"observed",kind:"Ark transfer"};
  assert.equal(activitySign(payment),"+");
  assert.equal(activitySign({...payment,kind:"Lightning send",direction:"out",status:"completed"}),"−");
  assert.equal(activitySign({...payment,kind:"Bitcoin withdrawal",direction:"out",status:"confirmed"}),"−");
  assert.equal(activitySign({...payment,kind:"Bitcoin withdrawal",direction:"out"}),"");
  for(const status of ["prepared","submitted","waiting","cancelled","expired","refunded","broadcast"] as const)
    assert.equal(activitySign({...payment,status}),"");
  for(const kind of ["Trade lock","Trade","Ark renewal"] as const)
    assert.equal(activitySign({...payment,kind}),"");
  for(const net of [0,1500,-1500])
    assert.equal(activitySign({...payment,kind:"Trade",amount:Math.abs(net),status:"submitted",net}),net===0?"":net>0?"+":"−");
});

const tx=(id:string,time=1):ArkTransaction=>({key:{arkTxid:id,boardingTxid:"",commitmentTxid:""},type:TxType.TxReceived,amount:1000,settled:false,createdAt:time});
test("later claim fragments and refund attempts retain their own unverified display status",()=>{
  const record=(attempts:unknown[])=>({attempts}) as Pick<CorridorSwapRecord,"attempts">;
  const observed={kind:"claim",transaction:{phase:"observed"}};
  assert.equal(lightningAttemptStatus(record([observed,{kind:"claim",transaction:{phase:"finalize_attempted"}}])),"submitted");
  assert.equal(lightningAttemptStatus(record([observed,{kind:"refund",transaction:{phase:"finalized"}}])),"submitted");
  assert.equal(lightningAttemptStatus(record([{kind:"fund",transaction:{phase:"prepared",reconcileOnly:true}}])),"submitted");
  assert.equal(lightningAttemptStatus(record([observed])),undefined);
});

for(const kind of ["lightning_receive","lightning_send"] as const){
  for(const phase of ["prepared","submit_attempted","submitted","finalize_prepared","finalize_attempted","finalized","observed"] as const){
    test(`SDK ${kind} Activity retains durable ${phase} progress after reopening`,async()=>{
      const swaps=new InMemoryAssetSwapRepository();
      const record=fixtureSwap(kind,"interrupted","pending",{
        fundingTxid:kind==="lightning_send"?"funding":undefined,
        attempts:[{kind:kind==="lightning_receive"?"claim":"fund",transaction:{id:"funding",phase}}] as CorridorSwapRecord["attempts"],
      });
      await swaps.saveSwapRecord(record);
      const reader=walletActivityReader("attempt-progress",arkHistory({getTransactionHistory:async()=>[]} as unknown as Wallet,swaps),()=>({operations:[]}));
      try{
        const page=await reader.read({account:"attempt-progress",ids:[]});
        assert.equal(page.items[0].status,phase==="prepared"?"prepared":phase==="observed"?"waiting":"submitted");
        assert.equal((await swaps.getSwapRecord(record.id) as CorridorSwapRecord)?.attempts?.[0].transaction.phase,phase);
      }finally{reader.close();}
    });
  }
}

test("completed SDK Lightning receipts load lazily in bounded pages and group refunds after a new reader",async()=>{
  const swaps=new InMemoryAssetSwapRepository();let reads=0;
  const page=swaps.getSwapRecordsPage.bind(swaps);
  swaps.getSwapRecordsPage=async request=>{reads++;assert.equal(request.limit,100);return page(request);};
  for(let i=0;i<125;i++)await swaps.saveSwapRecord(fixtureSwap("lightning_send",String(i).padStart(4,"0"),"refunded",{
    createdAt:i+1,updatedAt:i+1,fundingTxid:`fund-${i}`,refundTxid:`refund-${i}`,
  }));
  const wallet={getTransactionHistory:async()=>[tx("fund-0"),tx("refund-0")]} as unknown as Wallet;
  const empty=()=>({operations:[]});
  for(let reopen=0;reopen<2;reopen++){
    const before=reads,history=arkHistory(wallet,swaps),reader=walletActivityReader("sdk-history",history,empty);
    assert.equal(reads,before,"constructing owners must not read history");
    try{
      const first=await reader.read({account:"sdk-history",ids:[]});
      assert.equal(first.items.length,50);assert.equal(reads-before,2);
      assert.ok(first.items.every(row=>row.kind==="Lightning send"&&row.status==="refunded"&&row.refundedAmount===1100));
      const second=await reader.read({account:"sdk-history",before:first.next,ids:first.items.map(row=>row.id)});
      assert.equal(second.items.length,50);assert.equal(reads-before,2,"More reuses the same completed history snapshot");
      const third=await reader.read({account:"sdk-history",before:second.next,ids:[...first.items,...second.items].map(row=>row.id)});
      assert.equal(third.items.length,25);assert.equal(third.next,undefined);
    }finally{reader.close();}
  }
});

test("one changed Lightning ID updates 1,001 cached receipts without rereading completed records",async()=>{
  const swaps=new InMemoryAssetSwapRepository();
  const record=(id:string,state:CorridorSwapRecord["state"])=>fixtureSwap("lightning_send",id,state,{fundingTxid:`fund-${id}`});
  for(let i=0;i<1001;i++)await swaps.saveSwapRecord(record(String(i).padStart(4,"0"),"settled"));
  let pages=0,records=0;
  const getPage=swaps.getSwapRecordsPage.bind(swaps),get=swaps.getSwapRecord.bind(swaps);
  swaps.getSwapRecordsPage=async(...args)=>{pages++;return getPage(...args);};
  swaps.getSwapRecord=async id=>{records++;return get(id);};
  const history=arkHistory({getTransactionHistory:async()=>[]} as unknown as Wallet,swaps);
  const reader=walletActivityReader("incremental",history,()=>({operations:[]}));
  try{
    let current=mergeActivityPage({items:[]},await reader.read({account:"incremental",ids:[]}));
    assert.equal(pages,11);const unchanged=current.items.find(row=>row.id!=="lightning-send:1000");
    for(const state of ["pending","refunded"] as const){
      await swaps.saveSwapRecord(record("1000",state)); // Equal timestamps must not lose state transitions.
      for(let i=0;i<20;i++)history.invalidate("lightning","1000");
      current=mergeActivityPage(current,await reader.read({account:"incremental",ids:current.items.map(row=>row.id)}));
      assert.equal(current.items.find(row=>row.id==="lightning-send:1000")?.status,state==="pending"?"waiting":"refunded");
      assert.equal(current.items.find(row=>row.id===unchanged?.id),unchanged);
      assert.equal(pages,11,"warm updates must not enumerate another page");
    }
    assert.equal(records,2,"twenty hints coalesce to one exact row per refresh");
    await swaps.saveSwapRecord({...record("old-restored","settled"),createdAt:0,updatedAt:0});
    history.invalidate("lightning","old-restored");await history.read();
    assert.ok(history.lightning!.rows.some(row=>row.id==="lightning-send:old-restored"),"restored old timestamps still enter the projection");
    assert.equal(pages,11);assert.equal(records,3);
  }finally{reader.close();}
});

test("failed and overlapping exact receipt reads retain the prior projection and retry only changed IDs",async()=>{
  const swaps=new InMemoryAssetSwapRepository();
  const stored=fixtureSwap("lightning_send","saved","pending",{fundingTxid:"funding"});
  await swaps.saveSwapRecord(stored);
  let arkReads=0,reads=0,fail=true,release!:()=>void,entered!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
  const get=swaps.getSwapRecord.bind(swaps);
  swaps.getSwapRecord=async id=>{
    reads++;
    if(fail){fail=false;throw new Error("receipt read failed");}
    const snapshot=structuredClone(await get(id));
    if(reads===2){entered();await held;}
    return snapshot;
  };
  const history=arkHistory({getTransactionHistory:async()=>{arkReads++;return [];}} as unknown as Wallet,swaps);
  await history.read();const initial=history.lightning;
  history.invalidate("lightning","saved");
  await assert.rejects(history.read(),/receipt read failed/);
  assert.equal(history.lightning,initial);
  const reading=history.read();await waiting;
  await swaps.saveSwapRecord({...stored,state:"settled"});
  for(let i=0;i<20;i++)history.invalidate("lightning","saved");
  release();await reading;
  assert.equal(history.lightning!.rows[0].status,"waiting","valid completed reads publish before a coalesced follow-up");
  await history.read();await history.read();
  assert.equal(history.lightning!.rows[0].status,"completed");
  assert.equal(reads,3);assert.equal(arkReads,1);
});

test("a replacement account/repository cannot inherit a held incremental receipt read",async()=>{
  const original=new InMemoryAssetSwapRepository(),replacement=new InMemoryAssetSwapRepository();
  const record=fixtureSwap("lightning_send","same-id","settled",{fundingTxid:"funding"});
  await original.saveSwapRecord(record);
  await replacement.saveSwapRecord({...record,give:{...record.give,amount:toAtomicDecimal(2100n)},take:{...record.take,amount:toAtomicDecimal(2000n)}});
  const wallet={getTransactionHistory:async()=>[]} as unknown as Wallet,empty=()=>({operations:[]});
  const history=arkHistory(wallet,original),reader=walletActivityReader("original",history,empty);
  let release!:()=>void,entered!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
  const get=original.getSwapRecord.bind(original);
  original.getSwapRecord=async id=>{const value=await get(id);entered();await held;return value;};
  const fresh=walletActivityReader("replacement",arkHistory(wallet,replacement),empty);
  try{
    await reader.read({account:"original",ids:[]});history.invalidate("lightning","same-id");
    const pending=reader.read({account:"original",ids:[]});await waiting;reader.close();
    const page=await fresh.read({account:"replacement",ids:[]});assert.equal(page.items[0].amount,2000);
    release();await assert.rejects(pending,/session changed/);
    assert.equal((await fresh.read({account:"replacement",ids:[]})).items[0].amount,2000);
  }finally{release();reader.close();fresh.close();}
});
test("source-specific Activity hints refresh only the affected SDK history",async t=>{
  const swaps=new InMemoryAssetSwapRepository();
  let arkReads=0,swapPages=0;
  const getPage=swaps.getSwapRecordsPage.bind(swaps);
  swaps.getSwapRecordsPage=async(...args)=>{swapPages++;return getPage(...args);};
  const swap=fixtureSwap("lightning_send","saved","pending",{fundingTxid:"funding"});
  await swaps.saveSwapRecord(swap);
  let transactions=[tx("ordinary"),tx("funding")];
  const history=arkHistory({getTransactionHistory:async()=>{arkReads++;return transactions;}} as unknown as Wallet,swaps);
  const reader=walletActivityReader("source-hints",history,()=>({operations:[]}));
  const request={account:"source-hints",ids:[]};
  try{
    assert.equal(arkReads,0);assert.equal(swapPages,0);
    const first=await reader.read(request);
    assert.equal(first.items.find(row=>row.kind==="Lightning send")?.status,"waiting");
    assert.ok(!first.items.some(row=>row.id.startsWith("funding:")),"SDK grouping still hides internal funding");
    const baseline={arkReads,swapPages};
    transactions=[...transactions,tx("incoming")];
    history.invalidate("ark");
    const incoming=await reader.read(request);
    assert.ok(incoming.items.some(row=>row.txid==="incoming"));
    assert.equal(swapPages,baseline.swapPages,"Ark updates must not enumerate Lightning receipts");
    assert.equal(arkReads,baseline.arkReads+1);
    await swaps.saveSwapRecord({...swap,state:"settled",updatedAt:2});
    history.invalidate("lightning");
    const completed=await reader.read(request);
    assert.equal(completed.items.find(row=>row.kind==="Lightning send")?.status,"completed");
    assert.equal(arkReads,baseline.arkReads+1,"Lightning progress must not rebuild Ark history");
    assert.equal(swapPages,baseline.swapPages*2);
    await reader.read({...request,refresh:true});
    assert.equal(arkReads,baseline.arkReads+2);
    assert.equal(swapPages,baseline.swapPages*3,"explicit refresh still reads both sources");
    t.diagnostic(JSON.stringify({fixture:"independent Activity sources",arkHintSwapPages:0,lightningHintArkReads:0,explicitRefreshSources:2,liveNetwork:false}));
  }finally{reader.close();}
});

test("independent history refresh failures retain the successfully read SDK source",async()=>{
  const swaps=new InMemoryAssetSwapRepository();
  const getPage=swaps.getSwapRecordsPage.bind(swaps);
  let failSwaps=true,arkReads=0,swapPages=0;
  swaps.getSwapRecordsPage=async(...args)=>{swapPages++;if(failSwaps)throw new Error("swap storage unavailable");return getPage(...args);};
  const history=arkHistory({getTransactionHistory:async()=>{arkReads++;return [tx("observed")];}} as unknown as Wallet,swaps);
  await assert.rejects(history.read(),/swap storage unavailable/);
  failSwaps=false;
  assert.equal((await history.read())[0].key.arkTxid,"observed");
  assert.equal(arkReads,1,"retrying swap history must not repeat a successful Ark projection");
  assert.equal(swapPages,2);
});

test("restored SDK Lightning grouping replaces an already displayed raw transfer",async()=>{
  const swaps=new InMemoryAssetSwapRepository();
  const history=arkHistory({getTransactionHistory:async()=>[tx("funding"),tx("unrelated")]} as unknown as Wallet,swaps);
  const reader=walletActivityReader("restored-grouping",history,()=>({operations:[]}));
  try{
    const first=mergeActivityPage({items:[]},await reader.read({account:"restored-grouping",ids:[]}));
    const unrelated=first.items.find(row=>row.txid==="unrelated");
    await swaps.saveSwapRecord(fixtureSwap("lightning_send","saved","settled",{fundingTxid:"funding"}));
    history.invalidate("lightning");
    const page=await reader.read({account:"restored-grouping",ids:first.items.map(row=>row.id)});
    assert.deepEqual(page.removed,["funding:RECEIVED"]);
    const current=mergeActivityPage(first,page);
    assert.equal(current.items.length,2);
    assert.equal(current.items.find(row=>row.id==="lightning-send:saved")?.status,"completed");
    assert.equal(current.items.find(row=>row.txid==="unrelated"),unrelated);
  }finally{reader.close();}
});

test("Lightning hints during an Ark history read coalesce without repeating that Ark read",async()=>{
  const swaps=new InMemoryAssetSwapRepository();
  const getPage=swaps.getSwapRecordsPage.bind(swaps);
  let arkReads=0,swapPages=0,release!:()=>void,entered!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const started=new Promise<void>(resolve=>{entered=resolve;});
  swaps.getSwapRecordsPage=async(...args)=>{swapPages++;return getPage(...args);};
  const history=arkHistory({getTransactionHistory:async()=>{
    arkReads++;
    if(arkReads===2){entered();await held;}
    return [tx(String(arkReads))];
  }} as unknown as Wallet,swaps);
  await history.read();
  history.invalidate("ark");
  const reading=history.read();
  try{
    await started;
    for(let i=0;i<20;i++){
      history.invalidate("lightning");
      assert.equal(history.read(),reading);
    }
  }finally{release();}
  assert.equal((await reading)[0].key.arkTxid,"2");
  assert.equal(swapPages,1,"the in-flight Ark-only read must not fetch Lightning pages");
  await history.read();
  await history.read();
  assert.equal(arkReads,2);
  assert.equal(swapPages,2,"twenty overlapping hints need one Lightning follow-up");
});

test("public SDK history view never invokes Bitcoin; snapshots coalesce and invalidate without fetching the archive",async()=>{
  let reads=0,bitcoin=0,release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const wallet={async getBoardingTxs(){bitcoin++;throw new Error("Bitcoin reader must stay blocked");},
    async getTransactionHistory(){reads++;assert.deepEqual(await this.getBoardingTxs(),{boardingTxs:[],commitmentsToIgnore:new Set()});await held;return [tx("one")];}};
  const boarding=wallet.getBoardingTxs;
  const history=arkHistory(wallet as unknown as Wallet),first=history.read(),other=history.read();
  await Promise.resolve();history.invalidate();history.invalidate();release();
  assert.deepEqual(await first,await other);assert.equal(reads,1);
  await history.read();await history.read();assert.equal(reads,2);assert.equal(bitcoin,0);
  assert.equal(wallet.getBoardingTxs,boarding,"the financial wallet's provider must remain unchanged");
});

test("committed SDK hints and reset reconciliation reuse freshness; opening and explicit Refresh stay provider-backed",async()=>{
  const ages:number[]=[],filter={type:["default","arkade"]},options={requireSynced:true,unspentOnly:false};
  let notify!:(event:unknown)=>void,degraded=false,version=0;
  const manager={
    onContractEvent(callback:(event:unknown)=>void){notify=callback;return ()=>{};},
    getSyncState:()=>({mode:degraded?"degraded":"online"}),
    async getContractsWithVtxos(actualFilter:unknown,pageSize:unknown,actualOptions:typeof options&{maxSyncAgeMs:number}){
      if(actualFilter!==filter){
        assert.deepEqual(actualFilter,{type:["default","delegate","executor"]});
        assert.equal(actualOptions.unspentOnly,true);return [];
      }
      assert.equal(actualFilter,filter,"history must retain gated contracts");assert.equal(pageSize,100);
      assert.deepEqual(actualOptions,{...options,maxSyncAgeMs:actualOptions.maxSyncAgeMs});
      ages.push(actualOptions.maxSyncAgeMs);return [];
    },
  };
  const wallet={getContractManager:async()=>manager,getBalance:async()=>emptyArkBalance(),getAddress:async()=>"fixture",getSpendableVtxos:async()=>[],
    async readContracts(){return (await this.getContractManager()).getContractsWithVtxos(filter,100,options as never);},
    async getTransactionHistory(){await this.readContracts();return [tx(String(version))];}};
  const observer=observeWallet(wallet as unknown as Wallet,"freshness",()=>({operations:[]}),()=>{},()=>{},()=>{});
  try{
    await observer.refresh();
    assert.equal(ages.length,0,"closed Activity must remain lazy");
    await observer.read({account:"freshness",ids:[]});assert.deepEqual(ages,[0]);
    version++;notify({type:"vtxo_received",contract:{},vtxos:[]});
    const page=await observer.read({account:"freshness",ids:[]});
    assert.equal(page.items[0].txid,"1","event-driven history still projects current repository data");
    assert.deepEqual(ages,[0,30000]);
    notify({type:"connection_reset"});await observer.read({account:"freshness",ids:[]});
    assert.equal(ages.at(-1),30000,"the SDK already reconciled missed events before publishing reset");
    notify({type:"vtxo_received",contract:{},vtxos:[]});
    await observer.read({account:"freshness",ids:[],refresh:true});
    assert.equal(ages.at(-1),0,"explicit refresh upgrades a pending hint");
    degraded=true;notify({type:"vtxo_spent",contract:{},vtxos:[]});
    await observer.read({account:"freshness",ids:[]});
    assert.equal(ages.at(-1),0,"a failed SDK sync must retry the provider");
  }finally{observer.close();}
  assert.equal(await wallet.getContractManager(),manager,"the signing wallet and manager are not mutated");
});

test("a fresh history request survives in-flight hints and failed reads without downgrading",async()=>{
  const ages:number[]=[],manager={getSyncState:()=>({mode:"online"}),
    getContractsWithVtxos:async(_filter:unknown,_page:unknown,options:{maxSyncAgeMs:number})=>{ages.push(options.maxSyncAgeMs);return [];}};
  let fail=false,release!:()=>void,entered!:()=>void,hold:Promise<void>|undefined;
  const wallet={getContractManager:async()=>manager,async getTransactionHistory(){
    await (await this.getContractManager()).getContractsWithVtxos(undefined,undefined,{} as never);
    entered?.();await hold;if(fail)throw new Error("history unavailable");return [];
  }};
  const history=arkHistory(wallet as unknown as Wallet);
  await history.read();history.invalidate("ark");
  hold=new Promise<void>(resolve=>{release=resolve;});
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const reading=history.read();await started;
  history.invalidate();for(let i=0;i<20;i++)history.invalidate("ark");
  assert.equal(history.read(),reading);release();await reading;hold=undefined;
  fail=true;await assert.rejects(history.read(),/history unavailable/);
  history.invalidate("ark");fail=false;await history.read();await history.read();
  assert.deepEqual(ages,[0,30000,0,0],"failed fresh work and overlapping hints need one provider-backed retry");
});
test("wallet activity pages are bounded, stable and independent of navigation; provider observation is not settlement",()=>{
  const records={operations:[]};
  const rows=walletActivity(Array.from({length:125},(_,i)=>tx(String(i),i+1)),records);
  const a=activityPage(rows),b=activityPage(rows,a.next,a.items.map(row=>row.id)),c=activityPage(rows,b.next,[...a.items,...b.items].map(row=>row.id));
  assert.equal(a.items.length,50);assert.equal(b.items.length,50);assert.equal(c.items.length,25);assert.equal(c.next,undefined);
  assert.equal(new Set([...a.items,...b.items,...c.items].map(row=>row.id)).size,125);
  assert.ok(a.items.every(row=>row.status==="observed"));
  assert.equal(activityPage([...rows,...walletActivity([tx("new",999)],records)],a.next,a.items.map(row=>row.id)).items[0].id,b.items[0].id);
});

test("SDK exit history identifies a withdrawal without claiming Bitcoin confirmation",()=>{
  const commitment="ae".repeat(32);
  const [row]=walletActivity([{...tx(""),key:{arkTxid:"",boardingTxid:"",commitmentTxid:commitment},tag:"exit",type:TxType.TxSent,amount:20000}],
    {operations:[]});
  assert.equal(row.id,commitment);assert.equal(row.txid,commitment);
  assert.equal(row.kind,"Bitcoin withdrawal");assert.equal(row.amount,20000);assert.equal(row.status,"observed");
});

const pendingRows=(count:number)=>Array.from({length:count},(_,i)=>({id:`row-${i}`,kind:"Ark transfer" as const,
  direction:"out" as const,amount:1000,status:"prepared" as const,createdAt:100000-i}));
test("completing a displayed entry beyond the refreshed page updates by ID without moving loaded rows",()=>{
  const rows=pendingRows(51),first=activityPage(rows);
  const current={items:first.items,next:first.next},ids=current.items.map(row=>row.id);
  const projection=rows.map(row=>row.id==="row-0"?{...row,status:"completed" as const}:row);
  const result=activityPage(projection,undefined,ids);
  assert.ok(!result.items.some(row=>row.id==="row-0"));
  const merged=mergeActivityPage(current,result);
  assert.equal(merged.items[0].id,"row-0");assert.equal(merged.items[0].status,"completed");
  assert.equal(merged.items.length,51);assert.equal(merged.next,undefined);
});
test("More entries reconcile independently of the head; new gaps remain pageable without duplicates",()=>{
  const rows=pendingRows(125),first=activityPage(rows);
  let current=mergeActivityPage({items:[]},first);
  current=mergeActivityPage(current,activityPage(rows,current.next,current.items.map(row=>row.id)));
  const ids=current.items.map(row=>row.id);
  const projection=[...pendingRows(110).map(row=>({...row,id:`new-${row.id}`,createdAt:row.createdAt+100000})),
    ...rows.map(row=>row.id==="row-60"?{...row,status:"completed" as const}:row)];
  // A stale continuation can skip a newly inserted head. The next cursor must
  // still expose that gap while the already displayed second page is updated.
  current=mergeActivityPage(current,activityPage(projection,current.next,ids));
  assert.equal(current.items.find(row=>row.id==="row-60")?.status,"completed");
  assert.ok(current.next);
  while(current.next)current=mergeActivityPage(current,activityPage(projection,current.next,current.items.map(row=>row.id)));
  assert.equal(current.items.length,235);assert.equal(new Set(current.items.map(row=>row.id)).size,235);
  assert.deepEqual(current.items.slice(0,ids.length).map(row=>row.id),ids);
});
function displayedPayment(){
  const transaction=new Transaction();transaction.addInput({txid:"01".repeat(32),index:0});
  transaction.addOutput({script:Uint8Array.from([0x51,0x20,...new Uint8Array(32).fill(2)]),amount:1000n});
  const submit={stage:"submit" as const,request:{signedArkTx:btoa(String.fromCharCode(...transaction.toPSBT())),checkpointTxs:[]},payment:{destination:"display",owned:[]}};
  const operation:FinancialOperation={id:transaction.id,status:"uncertain",backupPending:false,submitDigest:undefined,finalizeDigest:undefined,
    exitTargets:[],stages:new Map([["submit",submit]])};
  const saved:SavedRecord={entity:`financial:${operation.id}:submit`,digest:"display-only",pending:1,dispatch:{state:"prepared"},
    event:{id:operation.id,pubkey:"",sig:"",kind:78,tags:[],created_at:1,content:"display-only"}};
  return {operation,submit,saved};
}
test("Activity reuses unchanged projections/metadata while commits, audit phases, SDK snapshots remain fresh",async()=>{
  const account=crypto.randomUUID(),f=displayedPayment();await saveRecovery(account,f.saved);
  let reads=0,parses=0,sdk=0;const get=IDBObjectStore.prototype.get,encoded=f.submit.request.signedArkTx;
  Object.defineProperty(f.submit.request,"signedArkTx",{get(){parses++;return encoded;}});
  IDBObjectStore.prototype.get=function(key){if(this.name==="records")reads++;return get.call(this,key);};
  const source={async getTransactionHistory(){sdk++;return [tx("external")];}} as unknown as Wallet;
  const history=arkHistory(source);
  const reader=walletActivityReader(account,history,()=>({operations:[f.operation]}));
  const request={account,ids:[f.operation.id]};
  const row=async()=>(await reader.read(request)).items.find(row=>row.id===f.operation.id)!;
  try{
    assert.equal((await row()).status,"prepared");const baseline={reads,parses};
    await Promise.all([row(),row()]);assert.deepEqual({reads,parses},baseline);assert.equal(sdk,1);
    await saveDispatch(account,f.saved.entity,f.saved.event.id,{state:"attempted"});const committedReads=reads;
    assert.equal((await row()).status,"submitted");assert.equal(reads,committedReads);
    await saveRecovery(account,{...f.saved,pending:0});assert.equal((await row()).status,"submitted","audit cannot erase dispatch evidence");
    f.operation.status="observed";f.operation.backupPending=true;assert.equal((await row()).status,"observed");
    f.operation.backupPending=false;assert.equal((await row()).status,"completed");
    f.operation.stages.set("submit",{...f.submit});await row();assert.ok(parses>baseline.parses,"audit phases replace cached projection facts");
    await reader.read({...request,refresh:true});assert.equal(sdk,2,"explicit SDK refresh remains effective");

  }finally{reader.close();IDBObjectStore.prototype.get=get;}
});
test("an Activity metadata read cannot overwrite a newer committed dispatch; failures retry and accounts stay isolated",async()=>{
  const account=crypto.randomUUID(),f=displayedPayment();await saveRecovery(account,f.saved);
  const history=()=>arkHistory({async getTransactionHistory(){return [];}} as unknown as Wallet);
  const reader=walletActivityReader(account,history(),()=>({operations:[f.operation]}));
  const request={account,ids:[f.operation.id]},get=IDBObjectStore.prototype.get;
  let entered!:()=>void,release!:()=>void,first=true;
  const held=new Promise<void>(resolve=>{entered=resolve;});
  IDBObjectStore.prototype.get=function(key){
    const result=get.call(this,key);
    if(first&&key===f.saved.entity){first=false;Object.defineProperty(result,"onsuccess",{set(callback){
      result.addEventListener("success",()=>{entered();release=()=>callback.call(result,new Event("success"));});
    }});}return result;
  };
  try{
    const pending=reader.read(request);await held;
    await saveDispatch(account,f.saved.entity,f.saved.event.id,{state:"attempted"});release();
    assert.equal((await pending).items[0].status,"submitted");assert.equal((await reader.read(request)).items[0].status,"submitted");
    const other=crypto.randomUUID();await saveRecovery(other,{...f.saved,event:{...f.saved.event,created_at:9}});
    const restored=walletActivityReader(other,history(),()=>({operations:[f.operation]}));
    let fail=true;IDBObjectStore.prototype.get=function(key){if(fail&&key===f.saved.entity){fail=false;throw new Error("read unavailable");}return get.call(this,key);};
    try{await assert.rejects(restored.read({...request,account:other}),/read unavailable/);
      const row=(await restored.read({...request,account:other})).items[0];assert.equal(row.status,"prepared");assert.equal(row.createdAt,9000);
    }finally{restored.close();}
  }finally{release?.();reader.close();IDBObjectStore.prototype.get=get;}
});
test("closing an Activity session during SDK history lookup never reads another session's journal",async()=>{
  let release!:(rows:ArkTransaction[])=>void,reads=0;
  const held=new Promise<ArkTransaction[]>(resolve=>{release=resolve;});
  const reader=walletActivityReader("old",arkHistory({getTransactionHistory:()=>held} as unknown as Wallet),()=>{
    reads++;return {operations:[]};
  });
  const pending=reader.read({account:"old",ids:[]});reader.close();release([]);
  await assert.rejects(pending,/Wallet session changed/);assert.equal(reads,0);
});

test("journal Activity reads amounts without encoding discarded addresses",()=>{
  const tx=new Transaction();tx.addInput({txid:"01".repeat(32),index:0});
  tx.addOutput({script:Uint8Array.from([0x51,0x20,...new Uint8Array(32).fill(2)]),amount:1000n});
  const request={signedArkTx:btoa(String.fromCharCode(...tx.toPSBT())),checkpointTxs:[]};
  const operations=Array.from({length:1000},(_,i)=>({id:String(i),status:"uncertain",backupPending:false,submitDigest:undefined,finalizeDigest:undefined,exitTargets:[],stages:new Map([["submit",{
    stage:"submit",request,payment:{destination:"fixture",owned:[]},
  }]])} as FinancialOperation));
  const original=ArkAddress.prototype.encode;let encodes=0;
  ArkAddress.prototype.encode=function(){encodes++;return original.call(this);};
  try{
    const started=performance.now();
    const rows=walletActivity([],{operations});
    console.info(JSON.stringify({fixture:"journal activity amounts",entries:rows.length,encodes,elapsedMs:performance.now()-started,liveNetwork:false}));
    assert.equal(rows.length,1000);assert.ok(rows.every(row=>row.amount===1000));assert.equal(encodes,0);
    for(const output of [{amount:1n},{script:Uint8Array.of(0x51)}]){
      const altered=Transaction.fromPSBT(tx.toPSBT());altered.updateOutput(0,output,true);
      const bad={...request,signedArkTx:btoa(String.fromCharCode(...altered.toPSBT()))};
      const op={...operations[0],stages:new Map([["submit",{stage:"submit" as const,request:bad,payment:{destination:"fixture",owned:[]}}]])};
      assert.throws(()=>walletActivity([],{operations:[op]}),/supported Bitcoin recipient/);
    }
  }finally{ArkAddress.prototype.encode=original;}
});

test("one SDK observer coalesces hints and detaches late balance/history callbacks on close",async()=>{
  let notify=()=>{},stops=0,reads=0,published=0,hints=0,failures=0;
  let release!:()=>void,entered!:()=>void;
  const held=new Promise<void>(r=>{release=r;}),started=new Promise<void>(r=>{entered=r;});
  const wallet={getContractManager:async()=>({getContractsWithVtxos:async()=>[],onContractEvent(callback:(event:unknown)=>void){notify=()=>callback({type:"connection_reset"});return ()=>{stops++;};}}),
    getBalance:async()=>emptyArkBalance(),getAddress:async()=>"fixture",async getSpendableVtxos(){reads++;if(reads===1){entered();await held;}return [];},
    getTransactionHistory:async()=>[]};
  const observer=observeWallet(wallet as unknown as Wallet,crypto.randomUUID(),()=>({operations:[]}),()=>{published++;},()=>{failures++;},()=>{hints++;});
  const first=observer.refresh();await started;
  notify();notify();assert.equal(observer.refresh(),first);
  release();await first;
  assert.equal(reads,2);assert.equal(published,2);assert.equal(hints,2);
  observer.close();await Promise.resolve();notify();await observer.refresh();
  assert.equal(stops,1);assert.equal(reads,2);assert.equal(hints,2);assert.equal(failures,0);
});
test("the SDK observation owner scopes pending trade wakeups to relevant scripts and reconnect",async()=>{
 let notify!:(event:unknown)=>void,provider=0,storage=0;
 const wallet={getContractManager:async()=>({getContractsWithVtxos:async()=>[],onContractEvent(callback:(event:unknown)=>void){notify=callback;return ()=>{};}}),
  getBalance:async()=>emptyArkBalance(),getAddress:async()=>"fixture",getSpendableVtxos:async()=>[],getTransactionHistory:async()=>[],
  walletRepository:{async getVtxosForScriptPage(){storage++;return {items:[]};}},indexerProvider:{async getVtxos(){provider++;return {vtxos:[]};}}} as unknown as Wallet;
 const observer=observeWallet(wallet,"scoped",()=>({operations:[]}),()=>{},()=>{},()=>{});
 const request={account:"scoped",ids:[],tradeTxids:["a".repeat(64)],tradeSpends:[{id:"a".repeat(64),trade:"fixture",inputs:[{txid:"b".repeat(64),vout:0,script:"51",spender:"c".repeat(64)}]}]};
 const settle=async()=>{for(let i=0;i<20;i++)await new Promise<void>(resolve=>setImmediate(resolve));};
 try{
  await observer.refresh();await observer.read(request);await settle();assert.deepEqual({provider,storage},{provider:1,storage:1});
  for(let i=0;i<20;i++)notify({type:"vtxo_spent",contractScript:"unrelated",vtxos:[]});
  await observer.read(request);await settle();assert.equal(provider,1);
  notify({type:"vtxo_spent",contractScript:"51",vtxos:[]});await settle();assert.equal(provider,2);
  notify({type:"connection_reset"});await observer.refresh();await settle();assert.equal(provider,3);
  await assert.rejects(observer.read({...request,account:"another"}),/session changed/);
  observer.close();notify({type:"vtxo_spent",contractScript:"51",vtxos:[]});await settle();assert.equal(provider,3);
 }finally{observer.close();}
});
test("verified trade display changes wake Activity without an unrelated SDK protocol hint",async()=>{
 let notices=0,hints=0;
 const input={txid:"b".repeat(64),vout:0,script:"51",spender:"c".repeat(64)};
 const wallet={getContractManager:async()=>({onContractEvent:()=>()=>{}}),getTransactionHistory:async()=>[],
  walletRepository:{async getVtxosForScriptPage(){return {items:[{address:"watch",vtxo:{...input,isSpent:true,spentBy:input.spender}}]};}}} as unknown as Wallet;
 const observer=observeWallet(wallet,"display",()=>({operations:[]}),()=>{},()=>{},()=>{hints++;},undefined,true,()=>{notices++;});
 try{
  await observer.read({account:"display",ids:[],tradeTxids:["a".repeat(64)],tradeSpends:[{id:"a".repeat(64),trade:"fixture",inputs:[input]}]});
  for(let i=0;i<20;i++)await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(notices,1);assert.equal(hints,0);
 }finally{observer.close();}
});

for(const fail of [false,true])test(`closed SDK observation suppresses a delayed ${fail?"failure":"snapshot"}`,async()=>{
  let release!:()=>void,entered!:()=>void,published=0,failed=0;
  const held=new Promise<void>(r=>{release=r;}),started=new Promise<void>(r=>{entered=r;});
  const wallet={getContractManager:async()=>({getContractsWithVtxos:async()=>[],onContractEvent:()=>()=>{}}),getBalance:async()=>emptyArkBalance(),getAddress:async()=>"fixture",
    async getSpendableVtxos(){entered();await held;if(fail)throw new Error("provider unavailable");return [];}};
  const observer=observeWallet(wallet as unknown as Wallet,crypto.randomUUID(),()=>({operations:[]}),()=>{published++;},()=>{failed++;},()=>{});
  const reading=observer.refresh(),done=fail?assert.rejects(reading,/provider unavailable/):reading;
  await started;observer.close();release();await done;
  assert.equal(published,0);assert.equal(failed,0);assert.deepEqual(observer.coins,[]);
});

 test("watch-only SDK events wake protocol observers without refreshing owned history or balance",async()=>{
  let notify!:(event:unknown)=>void,historyReads=0,balanceReads=0;const hints:boolean[]=[];
  const wallet={getContractManager:async()=>({getContractsWithVtxos:async()=>[],onContractEvent(callback:(event:unknown)=>void){notify=callback;return ()=>{};}}),
    getBalance:async()=>emptyArkBalance(),getAddress:async()=>"fixture",getSpendableVtxos:async()=>{balanceReads++;return [];},
    getTransactionHistory:async()=>{historyReads++;return [];}} as unknown as Wallet;
  const observer=observeWallet(wallet,"owner",()=>({operations:[]}),()=>{},()=>{},owned=>{hints.push(owned);});
  try{
    await observer.refresh();await observer.read({account:"owner",ids:[]});
    notify({type:"vtxo_received",contractScript:"watched",vtxos:[]});
    await observer.read({account:"owner",ids:[]});
    assert.deepEqual(hints,[false]);assert.equal(balanceReads,1);assert.equal(historyReads,1);
    notify({type:"vtxo_spent",contract:{},contractScript:"owned",vtxos:[]});
    await observer.refresh();await observer.read({account:"owner",ids:[]});
    assert.deepEqual(hints,[false,true]);assert.equal(historyReads,2);assert.equal(balanceReads,2);
    notify({type:"connection_reset"});await observer.refresh();
    assert.deepEqual(hints,[false,true,true]);
  }finally{observer.close();}
});


test("unchanged Activity rows retain their render identity while changed or removed fields update",()=>{
  const rows=pendingRows(1000).map(row=>({...row,backupPending:true}));
  const current={items:rows};
  const same=mergeActivityPage(current,{items:rows.slice(0,50).map(row=>({...row})),updates:rows.slice(50).map(row=>({...row})),removed:[]});
  assert.ok(same.items.every((row,i)=>row===rows[i]));
  const {backupPending:_,...withoutBackup}=rows[600];
  const changed={...rows[700],status:"completed" as const};
  const updated=mergeActivityPage(same,{items:[],updates:[withoutBackup,changed],removed:[]});
  assert.equal(updated.items[0],rows[0]);assert.equal(updated.items[600].backupPending,undefined);
  assert.equal(updated.items[700].status,"completed");assert.notEqual(updated.items[600],rows[600]);
});

test("sustained hints publish every completed snapshot before the next coalesced read",async()=>{
  let notify!:()=>void,reads=0,published=0,release!:()=>void;
  let entered!:()=>void;
  let started=new Promise<void>(resolve=>{entered=resolve;});
  const wallet={getContractManager:async()=>({getContractsWithVtxos:async()=>[],onContractEvent(callback:(event:unknown)=>void){notify=()=>callback({type:"connection_reset"});return ()=>{};}}),
    getBalance:async()=>emptyArkBalance(),getAddress:async()=>"fixture",async getSpendableVtxos(){reads++;entered();await new Promise<void>(resolve=>{release=resolve;});return [];}} as unknown as Wallet;
  const observer=observeWallet(wallet,"sustained",()=>({operations:[]}),()=>{published++;},()=>{},()=>{});
  const running=observer.refresh();
  try{
    for(let i=0;i<20;i++){
      await started;assert.equal(reads,i+1);
      started=new Promise<void>(resolve=>{entered=resolve;});
      notify();notify();release();
      await started;
      assert.equal(published,i+1,"completed reads publish while more hints continue");
    }
    observer.close();release();await running;
    assert.equal(published,20,"the closed session cannot publish its last pending read");
  }finally{observer.close();release?.();}
});

for(const kind of ["lightning_receive","lightning_send"] as const)
test(`terminal ${kind} Activity does not hide conflicting or unobserved attempts`,async()=>{
 const swaps=new InMemoryAssetSwapRepository(),record=fixtureSwap(kind,"terminal","settled",{recovery:"conflict"});
 await swaps.saveSwapRecord(record);
 const history=arkHistory({getTransactionHistory:async()=>[]} as unknown as Wallet,swaps);
 const reader=walletActivityReader("terminal",history,()=>({operations:[]}));
 try{
  assert.equal((await reader.read({account:"terminal",ids:[]})).items[0].status,"waiting");
  await swaps.saveSwapRecord({...record,recovery:undefined,attempts:[{kind:"fund",transaction:{phase:"submit_attempted"}}] as CorridorSwapRecord["attempts"]});
  history.invalidate("lightning",record.id);
  assert.equal((await reader.read({account:"terminal",ids:[]})).items[0].status,"submitted");
 }finally{reader.close();}
});

const row=(over:Partial<WalletActivity>):WalletActivity=>({
  id:"r",kind:"Ark transfer",direction:"in",amount:1000,status:"observed",...over,
} as WalletActivity);
test("only an observed Ark or Lightning payment may celebrate",()=>{
  assert.equal(celebratable(row({})),true);
  assert.equal(celebratable(row({direction:"out"})),true);
  assert.equal(celebratable(row({kind:"Lightning receive"})),true);
  // Maintenance and Bitcoin exits are not payments, and nothing celebrates an
  // outcome the projection has not observed.
  assert.equal(celebratable(row({kind:"Ark renewal"})),false);
  assert.equal(celebratable(row({kind:"Bitcoin boarding",direction:"in"})),false);
  assert.equal(celebratable(row({kind:"Bitcoin withdrawal",direction:"out"})),false);
  assert.equal(celebratable(row({status:"prepared"})),false);
  assert.equal(celebratable(row({status:"submitted"})),false);
  assert.equal(celebratable(row({status:"refunded"})),false);
});

test("a Lightning receipt replacing a raw Ark credit does not announce it again",()=>{
  const seen=new Set<string>();
  const raw=row({txid:"ab".repeat(32)});
  const grouped=row({id:"lightning:42",kind:"Lightning receive",status:"completed",txid:raw.txid});
  assert.equal(markPaymentSeen(seen,raw),true);
  assert.equal(markPaymentSeen(seen,grouped),false);
  assert.equal(markPaymentSeen(seen,{...grouped,txid:undefined}),false);
  assert.equal(markPaymentSeen(seen,row({id:"same-amount",txid:"cd".repeat(32)})),true);
});

test("wallet display cache coalesces duplicate writes and retries the latest failed write",async()=>{
  const writes:string[]=[];
  const failures:((error:Error)=>void)[]=[];
  const cache=walletSnapshotWriter(()=>{},snapshot=>{
    writes.push(snapshot.availableSats!);
    return new Promise<void>((_,reject)=>failures.push(reject));
  });
  const snapshot={accountID:"alice",availableSats:"1200"};
  cache(snapshot);cache({...snapshot});
  const newer={...snapshot,availableSats:"1100"};
  cache(newer);
  failures[0](new Error("old write failed"));await Promise.resolve();
  cache(newer);
  failures[1](new Error("latest write failed"));await Promise.resolve();
  cache(newer);
  assert.deepEqual(writes,["1200","1100","1100"]);
});
