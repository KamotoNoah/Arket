/// <reference lib="webworker" />
// Fixture-local counters around public production methods. No wallet values,
// histories or extra polling are retained; the normal worker handles every action.
import {Wallet,SingleKey,SeedIdentity,HDDescriptorProvider,RestIndexerProvider,ContractManager,isContractVtxoEvent} from "@arkade-os/sdk";
import {IndexedDbAssetSwapRepository} from "@arkade-os/swap";
import {PinnedArkProvider} from "../src/wallet/ark";
import {FinancialJournal} from "../src/wallet/financial";
import {CoordinatorChannel} from "../src/service";
import {WriterSession} from "../src/wallet/writer";
let byteAccounting=false;
let attributing=false;
const owners:Record<string,number>={};
// Detailed fixture-only attribution resolves a closed caller label in memory.
// No stack, argument, record, script, address or identifier leaves this worker.
function owner(kind:"indexer"|"contract-get"){
 if(!attributing)return;
 const limit=Error.stackTraceLimit;let stack:string;
 try{Error.stackTraceLimit=32;stack=new Error().stack??"";}finally{Error.stackTraceLimit=limit;}
 const label=(["runPeriodicSettle","pollContracts","pollWatchedScripts","getSpendableVtxos","fetchPendingVtxos","refreshOutpoints","prepareFunding","getAllSpendingPaths","getSpendablePaths","signWithDescriptor","getAddress","performContractSync","getContractsPage"] as const).find(name=>stack.includes(name))??"other";
 const key=`owner.${kind}.${label}`;owners[key]=(owners[key]??0)+1;
}
const counters={balanceReads:0,reconciliationRequests:0,publications:0,sdkSelections:0,preflightReads:0,vtxoReads:0,vtxoReadBytes:0,vtxoWrites:0,vtxoWriteBytes:0};
const balance=Wallet.prototype.getBalance,reconcile=FinancialJournal.prototype.reconcile;
Wallet.prototype.getBalance=async function(...args){counters.balanceReads++;return balance.apply(this,args);};
FinancialJournal.prototype.reconcile=function(...args){counters.reconciliationRequests++;return reconcile.apply(this,args);};
const spendable=Wallet.prototype.getSpendableVtxos;
Wallet.prototype.getSpendableVtxos=async function(filter){
  if(filter?.genericallySpendableOnly)counters.sdkSelections++;
  else if(filter?.requireSynced&&filter.maxSyncAgeMs===0&&!filter.withRecoverable)counters.preflightReads++;
  return spendable.call(this,filter);
};
// Observe native repository traffic only; no stored values survive the callback.
const bytes=(value:unknown)=>JSON.stringify(value,(_key,item)=>typeof item==="bigint"?item.toString():item)?.length??0;
for(const method of ["get","getAll","getAllKeys"] as const){
 const original=IDBObjectStore.prototype[method];
 IDBObjectStore.prototype[method]=function(this:IDBObjectStore,...args:unknown[]){
  const request=(original as (...args:unknown[])=>IDBRequest).apply(this,args);
  if(this.name==="contracts"&&method==="get")owner("contract-get");
  if(this.name==="vtxos"){
   counters.vtxoReads++;if(byteAccounting)request.addEventListener("success",()=>{counters.vtxoReadBytes+=bytes(request.result);},{once:true});
  }
  return request;
 } as typeof original;
}
const put=IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put=function(value,...args){
 if(this.name==="vtxos"){counters.vtxoWrites++;if(byteAccounting)counters.vtxoWriteBytes+=bytes(value);}
 return put.call(this,value,...args);
};
const publish=self.postMessage.bind(self);
let tracing=false,traceCount=0,traceDropped=0;
function phase(name:string,event:"start"|"end",start=performance.now()){
 if(!tracing)return;if(traceCount++>=256){traceDropped++;return;}
 publish({arketPhase:{name,event,at:performance.timeOrigin+performance.now(),durationMs:event==="end"?performance.now()-start:undefined}});
}
// Opt-in RFQ timing over already-performed SDK reads and subscription events.
// Never log scripts, records, signed requests, preimages or provider bodies.
let lightningTracing=false;
const lockups=new Map<string,"lightning_receive"|"lightning_send">();
const saveSwap=IndexedDbAssetSwapRepository.prototype.saveSwapRecord;
IndexedDbAssetSwapRepository.prototype.saveSwapRecord=async function(record){
 const result=await saveSwap.call(this,record);
 if(lightningTracing&&record.family==="rfq"&&(record.kind==="lightning_receive"||record.kind==="lightning_send")){
  lockups.set(record.lockupPkScript,record.kind);
 }
 return result;
};
const indexVtxos=RestIndexerProvider.prototype.getVtxos;
RestIndexerProvider.prototype.getVtxos=async function(...args){
 owner("indexer");
 const start=performance.now(),result=await indexVtxos.apply(this,args);
 if(lightningTracing){
  const scripts=args[0]?.scripts??[];
  for(const [script,kind]of lockups)if(scripts.includes(script)){
   const coins=result.vtxos.filter(coin=>coin.script===script);
   publish({arketLightning:{source:"indexer read",kind,startedAt:performance.timeOrigin+start,at:performance.timeOrigin+performance.now(),
    outputs:coins.length,spent:coins.filter(coin=>coin.isSpent||coin.spentBy||coin.settledBy).length}});
  }
 }
 return result;
};
const contractEvent=ContractManager.prototype.onContractEvent;
ContractManager.prototype.onContractEvent=function(callback){
 return contractEvent.call(this,event=>{
  if(lightningTracing&&event.type!=="connection_reset"){
   const kind=lockups.get(event.contractScript);
   if(kind)publish({arketLightning:{source:"contract event",kind,type:event.type,owned:isContractVtxoEvent(event),at:performance.timeOrigin+performance.now()}});
  }
  callback(event);
 });
};
// Public SDK calls only. The trace keeps names/timestamps, never arguments,
// scripts, responses, signed material or wallet history.
let tracingInstalled=false;
function installTracing(){
 if(tracingInstalled)return;tracingInstalled=true;
for(const [owner,names]of [
 [Wallet.prototype,["send","getSpendableVtxos"]],
 [PinnedArkProvider.prototype,["submitTx","finalizeTx","ordinaryObserved"]],
 [SingleKey.prototype,["sign"]],[SeedIdentity.prototype,["signDescriptorTransactions"]],
 [HDDescriptorProvider.prototype,["signWithDescriptor"]],
 [FinancialJournal.prototype,["prepareFunding","checkpoint"]],
 [WriterSession.prototype,["claim"]],
] as const){
 for(const name of names){
  const target=owner as unknown as Record<string,(...args:unknown[])=>Promise<unknown>>,original=target[name];
  target[name]=async function(this:unknown,...args:unknown[]){
   const started=performance.now();phase(name,"start");
   try{return await original.apply(this,args);}finally{phase(name,"end",started);}
  };
 }
}
 const send=CoordinatorChannel.prototype.send;
 CoordinatorChannel.prototype.send=async function(...args){
  const request=args[0].request;
  const name=`service.${request.operation}`,started=performance.now();phase(name,"start");
  try{return await send.apply(this,args);}finally{phase(name,"end",started);}
 };
 }
self.postMessage=((...args:Parameters<typeof self.postMessage>)=>{counters.publications++;return publish(...args);}) as typeof self.postMessage;
self.addEventListener("message",event=>{
 if(event.data.command.method==="fixtureLightningTracing"){
  event.stopImmediatePropagation();lightningTracing=event.data.command.enabled===true;if(!lightningTracing)lockups.clear();publish({id:event.data.id,result:{ready:true}});return;
 }
 if(event.data.command.method==="fixtureTracing"){
  event.stopImmediatePropagation();tracing=event.data.command.enabled===true;attributing=event.data.command.owners===true;if(tracing)installTracing();traceCount=0;traceDropped=0;for(const key of Object.keys(owners))delete owners[key];publish({id:event.data.id,result:{ready:true}});return;
 }
 if(event.data.command.method!=="fixtureCounters")return;
 event.stopImmediatePropagation();if(typeof event.data.command.bytes==="boolean")byteAccounting=event.data.command.bytes;
 publish({id:event.data.id,result:{...counters,...owners,traceDropped}});
});
await import("../src/wallet/worker");
