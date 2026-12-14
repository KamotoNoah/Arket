/// <reference lib="webworker" />
import {ContractManager,DefaultContractHandler,DefaultVtxo,InMemoryContractRepository,Transaction,IndexedDBWalletRepository,IndexedDBIntentRepository,type Wallet,type ExtendedVirtualCoin} from "@arkade-os/sdk";
import {type AssetSwapRepository,type SwapRecord} from "@arkade-os/swap";
import {fixtureSwap} from "./swap-record";
import {deriveKeys} from "../src/wallet/keys";
import {connectArk} from "../src/wallet/ark";
import {observeWallet,type ActivityRequest} from "../src/wallet/activity";
import {saveRecovery,saveDispatch,type SavedRecord} from "../src/wallet/recovery-store";
import type {FinancialOperation} from "../src/wallet/financial";
import {offchainFixture} from "./offchain-fixture";

let byteAccounting=false;
let groupedProfile:{manager:ContractManager;repository:IndexedDBWalletRepository;address:string;coin:ExtendedVirtualCoin}|undefined;
let storageProfile:{repo:IndexedDBWalletRepository;rows:ExtendedVirtualCoin[];address:string}|undefined;
let cursorRows=0;
const openIndexCursor=IDBIndex.prototype.openCursor;
IDBIndex.prototype.openCursor=function(...args:Parameters<typeof openIndexCursor>){
  const request=openIndexCursor.apply(this,args);
  if(this.objectStore.name==="vtxos")request.addEventListener("success",()=>{if(request.result)cursorRows++;});
  return request;
};
let observer:ReturnType<typeof observeWallet>,account:string,ids:string[]=[],operations:FinancialOperation[]=[];
let publishes=0,hints=0,failures=0,availableSats="0";
let releaseHistory:(()=>void)|undefined,historyEntered=false;
let sdkWallet:Wallet;
let sdkSwaps:AssetSwapRepository;
let contractSnapshots=0,contractRows=0,nativeReservationReads=0;
const lockedInputs=IndexedDBIntentRepository.prototype.getLockedVtxoOutpoints;
IndexedDBIntentRepository.prototype.getLockedVtxoOutpoints=function(){nativeReservationReads++;return lockedInputs.call(this);};
let localReads=0,sdkReads=0,vtxoReads=0,vtxoValueRows=0,vtxoKeyRows=0,vtxoReadBytes=0,vtxoWrites=0,vtxoWriteBytes=0,swapPages=0,terminalSwapPages=0,reservationPages=0,reservationRecords=0,reservationBytes=0,bytes=0,rfqRecords=0,rfqBytes=0;
function readRfq(records:SwapRecord[]){rfqRecords+=records.length;if(byteAccounting)rfqBytes+=new TextEncoder().encode(JSON.stringify(records)).length;}
// Count full-row materialization separately from lightweight primary keys.
// JSON/UTF-8 accounting is opt-in and never part of the lightweight timing run.
function accountVtxos(request:IDBRequest,keys=false){
  request.addEventListener("success",()=>{
    const value=request.result,count=Array.isArray(value)?value.length:value?1:0;
    if(keys)vtxoKeyRows+=count;else vtxoValueRows+=count;
    if(byteAccounting&&value!==undefined)vtxoReadBytes+=new TextEncoder().encode(JSON.stringify(value)).length;
  },{once:true});
}
const get=IDBObjectStore.prototype.get;
const keys=IDBObjectStore.prototype.getAllKeys;
IDBObjectStore.prototype.getAllKeys=function(...args:Parameters<typeof keys>){
  const request=keys.apply(this,args);
  if(this.name==="vtxos"){vtxoReads++;accountVtxos(request,true);}
  return request;
};
const getAll=IDBObjectStore.prototype.getAll;
IDBObjectStore.prototype.getAll=function(...args:Parameters<typeof getAll>){
  const request=getAll.apply(this,args);
  if(this.name==="vtxos"){vtxoReads++;accountVtxos(request);}
  return request;
};
const indexGetAll=IDBIndex.prototype.getAll,indexKeys=IDBIndex.prototype.getAllKeys;
IDBIndex.prototype.getAll=function(...args:Parameters<typeof indexGetAll>){
  const request=indexGetAll.apply(this,args);
  if(this.objectStore.name==="vtxos"){vtxoReads++;accountVtxos(request);}
  return request;
};
IDBIndex.prototype.getAllKeys=function(...args:Parameters<typeof indexKeys>){
  const request=indexKeys.apply(this,args);
  if(this.objectStore.name==="vtxos"){vtxoReads++;accountVtxos(request,true);}
  return request;
};
const put=IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put=function(...args:Parameters<typeof put>){
  if(this.name==="vtxos"){vtxoWrites++;if(byteAccounting)vtxoWriteBytes+=JSON.stringify(args[0]).length;}
  return put.apply(this,args);
};
IDBObjectStore.prototype.get=function(key){
  if(this.name==="records")localReads++;
  const request=get.call(this,key);
  if(this.name==="vtxos"){vtxoReads++;accountVtxos(request);}
  if(byteAccounting&&this.name==="records")request.addEventListener("success",()=>{if(request.result)bytes+=JSON.stringify(request.result).length;},{once:true});
  return request;
};
self.onmessage=async({data:{id,command}})=>{try{
  if(command.kind==="profile mode"){
    byteAccounting=command.bytes===true;self.postMessage({id,result:{byteAccounting}});return;
  }
  if(command.kind==="groups setup"){
    await groupedProfile?.manager.dispose();await groupedProfile?.repository[Symbol.asyncDispose]();
    const repository=new IndexedDBWalletRepository(`groups-${crypto.randomUUID()}`),contracts=new InMemoryContractRepository(),fixture=await offchainFixture();
    const params={pubKey:await fixture.identity.xOnlyPublicKey(),serverPubKey:fixture.operatorKey,csvTimelock:{type:"seconds" as const,value:512n}};
    let address="",first!:ExtendedVirtualCoin;
    for(let i=0;i<500;i++){
      const terms={...params,csvTimelock:{type:"seconds" as const,value:BigInt((i+1)*512)}},script=new DefaultVtxo.Script(terms);
      const encoded=Array.from(script.pkScript,b=>b.toString(16).padStart(2,"0")).join(""),owned=script.address("tark",params.serverPubKey).encode();
      await contracts.saveContract({type:"default",params:DefaultContractHandler.serializeParams(terms),script:encoded,address:owned,state:"active",createdAt:i,watch:"retained"});
      const coins:ExtendedVirtualCoin[]=Array.from({length:20},(_,j)=>({txid:String(i*20+j).padStart(64,"0"),vout:0,value:1000+i*20+j,script:encoded,
        status:{confirmed:false},createdAt:new Date(1800000000000),isUnrolled:false,isSpent:false,isSwept:false,isPreconfirmed:true,commitmentTxIds:[],spentBy:"",
        tapTree:script.encode(),forfeitTapLeafScript:script.leaves[0],proofTapLeafScript:script.leaves[0]}));
      await repository.saveVtxos(owned,coins);if(i===0){address=owned;first=coins[0];}
    }
    // No contracts are watched, so this read-only repository fixture does no
    // provider work. Public manager projection and repository decoding are real.
    const indexer={async getVtxos(){return {vtxos:[]};}} as unknown as import("@arkade-os/sdk").IndexerProvider;
    const manager=await ContractManager.create({walletRepository:repository,contractRepository:contracts,indexerProvider:indexer});
    groupedProfile={manager,repository,address,coin:first};self.postMessage({id,result:{contracts:500,outputs:10000}});return;
  }
  if(command.kind==="groups read"){
    const {manager,repository,address,coin}=groupedProfile!;
    if(command.update){coin.isSwept=!coin.isSwept;await repository.saveVtxos(address,[coin]);}
    const before={vtxoReads,vtxoValueRows,cursorRows},start=performance.now();
    const groups=await manager.getStoredContractsWithVtxos();
    let total=0,sum=0;for(const group of groups)for(const coin of group.vtxos){total++;sum+=coin.value;if(coin.contractScript!==group.contract.script)throw new Error("group mismatch");}
    self.postMessage({id,result:{elapsedMs:performance.now()-start,groups:groups.length,total,sum,
      reads:vtxoReads-before.vtxoReads,rows:vtxoValueRows-before.vtxoValueRows,cursorRows:cursorRows-before.cursorRows}});return;
  }
  if(command.kind==="storage setup"){
    await storageProfile?.repo[Symbol.asyncDispose]();
    const repo=new IndexedDBWalletRepository(`storage-profile-${crypto.randomUUID()}`),fixture=await offchainFixture();
    const all:ExtendedVirtualCoin[]=Array.from({length:10000},(_,i)=>({txid:String(i).padStart(64,"0"),vout:0,value:1000+i,
      script:Array.from(fixture.script.pkScript,b=>b.toString(16).padStart(2,"0")).join(""),status:{confirmed:false},createdAt:new Date(1800000000000),
      isUnrolled:false,isSpent:false,isSwept:false,isPreconfirmed:true,commitmentTxIds:[],spentBy:"",tapTree:fixture.inputs[0].tapTree,
      forfeitTapLeafScript:fixture.inputs[0].tapLeafScript,proofTapLeafScript:fixture.inputs[0].tapLeafScript}));
    const perAddress=all.length/command.addresses;
    for(let i=0;i<command.addresses;i++)await repo.saveVtxos(`profile-${i}`,all.slice(i*perAddress,(i+1)*perAddress));
    storageProfile={repo,rows:all.slice(0,perAddress),address:"profile-0"};
    self.postMessage({id,result:{ready:true,rows:perAddress,total:all.length}});return;
  }
  if(command.kind==="storage profile"){
    const {repo,rows,address}=storageProfile!;
    let updates=rows;
    if(command.phase==="one changed")rows[0]={...rows[0],isSwept:true};
    if(command.phase==="sparse")updates=[rows[0]];
    if(command.phase==="duplicates")updates=[{...rows[0],value:999},rows[0]];
    const before={vtxoReads,vtxoValueRows,vtxoKeyRows,vtxoReadBytes,vtxoWrites,vtxoWriteBytes},start=performance.now();
    await repo.saveVtxos(address,updates);
    self.postMessage({id,result:{phase:command.phase,elapsedMs:performance.now()-start,comparisonReads:vtxoReads-before.vtxoReads,
      readBytes:byteAccounting?vtxoReadBytes-before.vtxoReadBytes:undefined,writes:vtxoWrites-before.vtxoWrites,writeBytes:byteAccounting?vtxoWriteBytes-before.vtxoWriteBytes:undefined}});return;
  }
  if(command.kind==="script pages"){
    const {repo,rows}=storageProfile!,before={cursorRows,vtxoReads,vtxoValueRows,vtxoKeyRows},start=performance.now();
    let after:import("@arkade-os/sdk").ScriptVtxoCursor|undefined,total=0,sum=0,order=0,pages=0;
    do{
      const page=await repo.getVtxosForScriptPage(rows[0].script,{limit:100,after},{unspentOnly:command.unspent===true});pages++;
      for(const row of page.items){total++;sum+=row.vtxo.value;order=(Math.imul(order,31)+Number.parseInt(row.vtxo.txid.slice(-8),16))>>>0;}
      after=page.nextCursor;
    }while(after);
    self.postMessage({id,result:{elapsedMs:performance.now()-start,total,sum,order,pages,cursorRows:cursorRows-before.cursorRows,
      bulkReads:vtxoReads-before.vtxoReads,bulkRows:vtxoValueRows-before.vtxoValueRows,keyRows:vtxoKeyRows-before.vtxoKeyRows}});return;
  }
  if(command.kind==="setup"){
    const keys=deriveKeys(command.phrase);account=keys.accountID;
    const {wallet,swaps}=await connectArk(keys.bitcoin,account,()=>undefined);
    sdkWallet=wallet;
    sdkSwaps=swaps;
    const manager=await wallet.getContractManager(),snapshot=manager.getContractsWithVtxos.bind(manager);
    manager.getContractsWithVtxos=async(...args)=>{contractSnapshots++;const rows=await snapshot(...args);contractRows+=rows.reduce((sum,row)=>sum+row.vtxos.length,0);return rows;};
    const readSwaps=swaps.getSwapRecordsPage!.bind(swaps);
    swaps.getSwapRecordsPage=async(...args)=>{
      swapPages++;
      const page=await readSwaps(...args);if(page.items.some(r=>r.family==="rfq"&&["settled","refunded","failed"].includes(r.state)))terminalSwapPages++;
      readRfq(page.items);return page;
    };
    const readReserved=swaps.getReservedSwapRecordsPage.bind(swaps);
    swaps.getReservedSwapRecordsPage=async page=>{
      reservationPages++;
      const result=await readReserved(page);
      reservationRecords+=result.items.length;
      if(byteAccounting)reservationBytes+=new TextEncoder().encode(JSON.stringify(result.items)).length;
      return result;
    };
    const getSwap=swaps.getSwapRecord.bind(swaps);
    swaps.getSwapRecord=async id=>{const record=await getSwap(id);if(record)readRfq([record]);return record;};
    const read=wallet.getTransactionHistory;
    wallet.getTransactionHistory=async function(){
      sdkReads++;
      if(releaseHistory){
        historyEntered=true;
        await new Promise<void>(resolve=>{releaseHistory=resolve;});
      }
      return read.call(this);
    };
    const records:SavedRecord[]=[];
    for(let i=0;i<command.journal;i++){
      const tx=new Transaction();tx.addInput({txid:"01".repeat(32),index:i});
      tx.addOutput({script:Uint8Array.from([0x51,0x20,...new Uint8Array(32).fill(2)]),amount:1000n});
      const encoded=btoa(String.fromCharCode(...tx.toPSBT())),entity=`financial:${tx.id}:submit`;
      ids.push(tx.id);
      operations.push({id:tx.id,status:"uncertain",backupPending:false,submitDigest:undefined,finalizeDigest:undefined,exitTargets:[],stages:new Map([["submit",{
        stage:"submit",request:{signedArkTx:encoded,checkpointTxs:[]},payment:{destination:"fixture",owned:[]},
      }]])});
      records.push({entity,event:{id:tx.id,pubkey:"",sig:"",kind:78,tags:[],created_at:1800000000-i,content:"x".repeat(16384)},
        digest:"fixture-display-only",pending:0,dispatch:{state:"prepared"}});
    }
    // Synthetic local display records only: never installed as authority, signed,
    // submitted, audited or published. Real IndexedDB clone cost is measured.
    if(records.length){
      await saveRecovery(account,records[0]);
      const db=await new Promise<IDBDatabase>(resolve=>{const open=indexedDB.open(`arket.v3.mutinynet:arket-local-v1.recovery:${account}`);open.onsuccess=()=>resolve(open.result);});
      await new Promise<void>((resolve,reject)=>{const tx=db.transaction("records","readwrite");for(const record of records)tx.objectStore("records").put(record);
        tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});db.close();
    }
    observer=observeWallet(wallet,account,()=>({operations}),snapshot=>{publishes++;availableSats=snapshot.availableSats;},()=>{failures++;},()=>{hints++;},swaps);
    await observer.refresh();
    keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);
    self.postMessage({id,result:{ready:true}});return;
  }
  if(command.kind==="stats"){
    self.postMessage({id,result:{vtxoCursorRows:cursorRows,publishes,hints,failures,contractSnapshots,contractRows,nativeReservationReads,sdkReads,vtxoReads,vtxoValueRows,vtxoKeyRows,vtxoReadBytes,vtxoWrites,vtxoWriteBytes,swapPages,terminalSwapPages,reservationPages,reservationRecords,reservationBytes,historyEntered,availableSats}});return;
  }
  if(command.kind==="lightning receipt"){
    // Synthetic SDK display data only; no swap manager, signing or funding.
    // Native browser journeys cover the same signal from actual SDK callbacks.
    const rfqId="ed".repeat(32);
    await sdkSwaps.saveSwapRecord(fixtureSwap("lightning_send",rfqId,"settled",{fundingTxid:"ef".repeat(32)}));
    observer.invalidateHistory("lightning",rfqId);
    self.postMessage({id,result:{rfqId}});return;
  }
  if(command.kind==="seed lightning history"){
    const signed=await offchainFixture();
    const response=await signed.transport.submitTx(signed.request.signedArkTx,signed.request.checkpointTxs);
    const transaction={...signed.request,id:response.arkTxid,phase:"observed" as const,response};
    for(let i=0;i<1001;i++){
      const rfqId=`receipt-${String(i).padStart(4,"0")}`;
      // Disposable display history, carrying real SDK-signed PSBTs. These are
      // never admitted to a financial manager or used as payment authority.
      await sdkSwaps.saveSwapRecord(fixtureSwap("lightning_send",rfqId,"settled",{createdAt:i+1,fundingTxid:response.arkTxid,
        attempts:[{kind:"fund",inputs:signed.inputs,transaction}] as never}));
    }
    observer.invalidateHistory("lightning");
    self.postMessage({id,result:{rfqId:"receipt-1000",records:1001,signed:true}});return;
  }
  if(command.kind==="change lightning history"){
    const stored=await sdkSwaps.getSwapRecord(command.rfqId);
    if(stored?.family!=="rfq")throw new Error("fixture receipt missing");
    await sdkSwaps.saveSwapRecord({...stored,state:stored.state==="settled"?"refunded":"settled",updatedAt:1});
    observer.invalidateHistory("lightning",command.full?undefined:command.rfqId);
    self.postMessage({id,result:{ready:true}});return;
  }
  if(command.kind==="hold history"){
    historyEntered=false;releaseHistory=()=>{};
    self.postMessage({id,result:{ready:true}});return;
  }
  if(command.kind==="release history"){
    const release=releaseHistory;releaseHistory=undefined;release?.();
    self.postMessage({id,result:{ready:true}});return;
  }
  if(command.kind==="replace"){
    observer.close();
    observer=observeWallet(sdkWallet,account,()=>({operations}),snapshot=>{publishes++;availableSats=snapshot.availableSats;},()=>{failures++;},()=>{hints++;},sdkSwaps);
    await observer.refresh();
    self.postMessage({id,result:{ready:true}});return;
  }
  if(command.kind==="foreground"){
    const started=performance.now();await sdkWallet.getAddress();
    self.postMessage({id,result:{sdkAddressMs:performance.now()-started}});return;
  }
  if(command.kind==="dispatch"){
    const op=operations[command.index];await saveDispatch(account,`financial:${op.id}:submit`,op.id,{state:"attempted"});
    self.postMessage({id,result:{ready:true}});return;
  }
  if(command.kind==="complete")operations[command.index].status="observed";
  const before={cursorRows,contractSnapshots,contractRows,nativeReservationReads,localReads,sdkReads,vtxoReads,vtxoValueRows,vtxoKeyRows,vtxoReadBytes,vtxoWrites,vtxoWriteBytes,swapPages,terminalSwapPages,reservationPages,reservationRecords,reservationBytes,bytes,rfqRecords,rfqBytes},started=performance.now();
  const page=await observer.read({account,before:command.before,ids:command.ids??[...(command.displayed?ids.slice(0,command.displayed):[]),...(command.txid?[`${command.txid}:RECEIVED`,`${command.txid}:SENT`]:[]),
    ...(command.rfqId?[`lightning-send:${command.rfqId}`]:[])],refresh:command.refresh} as ActivityRequest);
  self.postMessage({id,result:{elapsedMs:performance.now()-started,contractSnapshots:contractSnapshots-before.contractSnapshots,contractRows:contractRows-before.contractRows,nativeReservationReads:nativeReservationReads-before.nativeReservationReads,localReads:localReads-before.localReads,sdkReads:sdkReads-before.sdkReads,
    vtxoCursorRows:cursorRows-before.cursorRows,vtxoReads:vtxoReads-before.vtxoReads,vtxoValueRows:vtxoValueRows-before.vtxoValueRows,vtxoKeyRows:vtxoKeyRows-before.vtxoKeyRows,vtxoReadBytes:vtxoReadBytes-before.vtxoReadBytes,vtxoWrites:vtxoWrites-before.vtxoWrites,vtxoWriteBytes:vtxoWriteBytes-before.vtxoWriteBytes,
    swapPages:swapPages-before.swapPages,reservationPages:reservationPages-before.reservationPages,reservationRecords:reservationRecords-before.reservationRecords,reservationBytes:reservationBytes-before.reservationBytes,terminalSwapPages:terminalSwapPages-before.terminalSwapPages,
    lightningStatus:[...page.items,...page.updates].find(row=>row.id===`lightning-send:${command.rfqId}`)?.status,
    recordBytes:bytes-before.bytes,rfqRecords:rfqRecords-before.rfqRecords,rfqBytes:rfqBytes-before.rfqBytes,items:page.items.length,updates:page.updates.length,next:page.next,firstStatus:[...page.items,...page.updates].find(row=>row.id===ids[0])?.status,
    rowIDs:[...page.items,...page.updates].map(row=>row.id),publishes,hints,failures}});
}catch(error){self.postMessage({id,error:String(error)});}};
