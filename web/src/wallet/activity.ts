import {collectIntents,collectScriptVtxos,getAllNormalizedVtxos,Transaction,TxType,isContractVtxoEvent,type IntentRepository,type ArkTransaction,type Wallet} from "@arkade-os/sdk";
import {type AssetSwapRepository,type SwapRecord} from "@arkade-os/swap";
import {financialDisplay, type FinancialOperation} from "./financial";
import {financialPSBT} from "./psbt";
import {fromBase64} from "../protocol";
import {paymentOutput} from "./payment";
import type {LocalDispatch} from "./recovery-store";
import {recoveryRecord,watchRecoveryRecords,saveTradeObservation,type SavedRecord} from "./recovery-store";
import {withdrawalDetails,intentBinding,type ObservedIntent} from "./withdrawal";
import {arkSnapshot,arkOnlyHistory} from "./ark";
import {lightningAttemptStatus,lightningRecordIssue} from "./types";
import {retryDelay} from "./recovery";

export type WalletActivity={id:string;kind:"Trade"|"Trade lock"|"Ark transfer"|"Lightning receive"|"Lightning send"|"Bitcoin boarding"|"Bitcoin withdrawal"|"Ark renewal";
  direction:"in"|"out";amount:number;status:"prepared"|"submitted"|"observed"|"completed"|"waiting"|"expired"|"cancelled"|"refunded"|"broadcast"|"confirmed";
  backupPending?:boolean;createdAt?:number;txid?:string;refundTxid?:string;entity?:string;lightningReceiptID?:string;fee?:number;refundedAmount?:number;address?:string;nativeIntent?:boolean;tradeID?:string;tradeStatus?:string;eventSequence?:string;net?:number;breakdown?:{
    tradeAmount:number;principal:number;deposit:number;returned:number;penalty:number;fee:number;payout:number;
    compensation?:{amount:number;received:boolean};
  }};
import type {TradeSpend} from "../trade/activity";

export type {TradeSpend} from "../trade/activity";
export type ActivityRequest={account:string;before?:string;refresh?:boolean;local?:boolean;ids:string[];tradeTxids?:string[];tradeSpends?:TradeSpend[]};
export type WalletActivityPage={items:WalletActivity[];updates:WalletActivity[];removed:string[];next?:string;observedTransactions?:{id:string;createdAt?:number}[]};
export type ActivityList={items:WalletActivity[];next?:string};
export type ActivityRecords={operations:Iterable<FinancialOperation>};

// SDK 0.5.0 has neither an Ark-only history option nor a history cursor. Keep
// its public history projection and freshness options on a read-only view.
// Boarding facts come from our exact journal; navigation cannot unlock Bitcoin
// reads on the financial wallet. Cache one SDK snapshot, page the result.
export function arkHistory(wallet:Wallet,swaps?:AssetSwapRepository){
  let needsArk:"fresh"|"observed"|undefined="fresh",rows:ArkTransaction[]=[],reading:Promise<ArkTransaction[]>|undefined;
  let lightningRequest:"all"|Set<string>|undefined=swaps?"all":undefined;
  let lightning:LightningHistory|undefined;
  let withdrawals:WalletActivity[]=[],withdrawalRequest:"all"|Set<string>|undefined=wallet.intentRepository?"all":undefined;
  let withdrawalEntries=new Map<string,WithdrawalEntry>();

  return {
    get lightning(){return lightning;},
    get withdrawals(){return withdrawals;},
    // Contract observations and RFQ progress have different sources. Keep one
    // lazy snapshot, without rebuilding the unrelated SDK projection on a hint.
    invalidate(source?:"ark"|"lightning"|"withdrawal",id?:string){
      let changed=false;
      if(source===undefined||source==="ark"){
        changed=!needsArk;
        if(source===undefined||!needsArk)needsArk=source==="ark"?"observed":"fresh";
      }
      if((source===undefined||source==="lightning")&&swaps){
        if(!id){
          changed ||= lightningRequest!=="all";
          lightningRequest="all";
        }else if(lightningRequest!=="all"){
          lightningRequest??=new Set();
          changed ||= !lightningRequest.has(id);
          lightningRequest.add(id);
        }
      }
      if((source===undefined||source==="withdrawal")&&wallet.intentRepository){
        if(!id){changed ||= withdrawalRequest!=="all";withdrawalRequest="all";}
        else if(withdrawalRequest!=="all"){
          withdrawalRequest??=new Set();changed ||= !withdrawalRequest.has(id);withdrawalRequest.add(id);
        }
      }
      return changed;
    },
    read(){
      if(reading)return reading;
      if(!needsArk&&!lightningRequest&&!withdrawalRequest)return Promise.resolve(rows);
      return reading=Promise.resolve().then(async()=>{
        const readArk=needsArk,readLightning=lightningRequest,readWithdrawals=withdrawalRequest;
        needsArk=undefined;lightningRequest=undefined;withdrawalRequest=undefined;
        // Join source reads even on failure, so a retry cannot race an older
        // projection. Successful work stays valid; only the failed source retries.
        const [transactions,receipts,settlements]=await Promise.allSettled([
          Promise.resolve().then(()=>readArk?arkOnlyHistory(wallet,readArk==="observed"):rows),
          Promise.resolve().then(()=>readLightning&&swaps?sdkLightningHistory(swaps,lightning,readLightning):lightning),
          Promise.resolve().then(()=>readWithdrawals&&wallet.intentRepository?withdrawalHistory(wallet.intentRepository,withdrawalEntries,readWithdrawals):withdrawalEntries),
        ]);
        if(transactions.status==="fulfilled")rows=transactions.value;
        else if(readArk==="fresh"||!needsArk)needsArk=readArk;
        if(receipts.status==="fulfilled")lightning=receipts.value;
        else if(readLightning==="all")lightningRequest="all";
        else if(readLightning)for(const id of readLightning)this.invalidate("lightning",id);
        if(settlements.status==="fulfilled"){
          if(readWithdrawals){withdrawalEntries=settlements.value;withdrawals=[...withdrawalEntries.values()].map(entry=>entry.row);}
        }else {
          if(readWithdrawals==="all")withdrawalRequest="all";
          else if(readWithdrawals)for(const id of readWithdrawals)this.invalidate("withdrawal",id);
          throw settlements.reason;
        }
        if(transactions.status==="rejected")throw transactions.reason;
        if(receipts.status==="rejected")throw receipts.reason;
        return rows;
      }).finally(()=>{reading=undefined;});
    },
  };
}
// Activity lazily projects SDK history in bounded public pages. The SDK also
// reads its own records at admission; this display owner keeps one row snapshot,
// without swap secrets or independently maintained completion state.
type LightningHistory={entries:Map<string,{row?:WalletActivity;covered:readonly string[]}>;rows:WalletActivity[];covered:string[]};
async function sdkLightningHistory(swaps:AssetSwapRepository,previous?:LightningHistory,changed:"all"|Set<string>="all"):Promise<LightningHistory>{
  const entries=new Map(changed==="all"?undefined:previous?.entries);
  const remember=(record:SwapRecord)=>{
    if(record.family!=="rfq")return;
    const covered=[record.fundingTxid,record.refundTxid,...record.lockupSpendTxids??[],...record.attempts?.map(a=>a.transaction.id)??[]].filter((id):id is string=>!!id);
    entries.set(record.id,{row:sdkLightningRow(record),covered});
  };
  if(changed!=="all"){
    for(const id of changed){
      const record=await swaps.getSwapRecord(id);
      if(record)remember(record);else entries.delete(id);
    }
  }else{
    let after:string|undefined;
    do{
      const page=await swaps.getSwapRecordsPage({limit:100,after});
      for(const record of page.items)remember(record);
      after=page.nextCursor;
    }while(after);
  }
  const rows:WalletActivity[]=[],covered:string[]=[];
  for(const entry of entries.values()){
    if(entry.row)rows.push(entry.row);
    covered.push(...entry.covered);
  }
  return {entries,rows,covered};
}
function sdkLightningRow(record:SwapRecord):WalletActivity|undefined{
  if(record.family!=="rfq"||!["lightning_receive","lightning_send"].includes(record.kind))return;
  const incoming=record.kind==="lightning_receive",give=Number(record.give.amount),take=Number(record.take.amount);
  const attemptStatus=lightningAttemptStatus(record);
  return {id:`${incoming?"lightning":"lightning-send"}:${record.id}`,entity:`rfq:${record.id}`,lightningReceiptID:record.id,
    kind:incoming?"Lightning receive":"Lightning send",direction:incoming?"in":"out",amount:take,
    fee:give-take,createdAt:record.createdAt*1000,
    txid:incoming?record.attempts?.find(a=>a.kind==="claim")?.transaction.id:record.fundingTxid,
    refundedAmount:!incoming&&record.state==="refunded"?give:undefined,
    status:attemptStatus??(lightningRecordIssue(record)?"waiting":record.state==="settled"?"completed":record.state==="refunded"?incoming?"expired":"refunded":
      record.state==="failed"?"expired":record.fundingTxid||incoming?"waiting":"prepared")};
}

// Lazy display over the SDK's durable intents; no Bitcoin calls or new operation store.
type WithdrawalEntry={binding:string;row:WalletActivity};
async function withdrawalHistory(repository:IntentRepository,previous:Map<string,WithdrawalEntry>,changed:"all"|Set<string>){
  const entries=new Map(changed==="all"?undefined:previous);
  // Only repository failures retry the read. A malformed retained row cannot
  // suppress unrelated receipts or manufacture terminal evidence.
  const saved=await collectIntents(repository,changed==="all"?undefined:{proofTxIds:[...changed]});
  if(changed!=="all")for(const id of changed)entries.delete(id);
  for(const intent of saved){
    try{
      const binding=intentBinding(intent),prior=previous.get(intent.proofTxId);
      const row=withdrawalRow(intent as ObservedIntent,binding,prior?.binding===binding?prior.row:undefined);
      if(row)entries.set(intent.proofTxId,{binding,row});
    }catch{}
  }
  return entries;
}
function withdrawalRow(saved:ObservedIntent,binding:string,previous?:WalletActivity):WalletActivity|undefined{
  let terms=previous&&{amount:String(previous.amount),fee:String(previous.fee),address:previous.address};
  if(!terms){
  const message=JSON.parse(saved.registerProofMessage);
  if(message.type!=="register"||!message.onchain_output_indexes?.length)return;
  if(message.onchain_output_indexes.length!==1)throw new Error("Saved withdrawal has an unsupported recipient scope.");
  const proof=Transaction.fromPSBT(fromBase64(saved.registerProof));
  if(proof.id!==saved.proofTxId)throw new Error("Saved withdrawal proof differs from its SDK identity.");
  terms=withdrawalDetails({proof:saved.registerProof,message},proof);
  }
  const observed=saved.withdrawalObservation;
  const verified=observed?.binding===binding&&observed.txid===saved.commitmentTransactionId;
  return {id:saved.proofTxId,kind:"Bitcoin withdrawal",direction:"out",amount:Number(terms.amount),fee:Number(terms.fee),address:terms.address,
    nativeIntent:true,txid:saved.commitmentTransactionId,createdAt:saved.createdAt,
    status:verified?observed.confirmed?"confirmed":"broadcast":saved.unsubmitted===binding?"cancelled":saved.state==="waiting_to_submit"?"prepared":"submitted"};
}

const activityID=(tx:ArkTransaction)=>tx.key.arkTxid||tx.key.commitmentTxid||tx.key.boardingTxid;
export function walletActivity(history:ArkTransaction[],records:ActivityRecords):WalletActivity[]{
  const rows:WalletActivity[]=[],covered=new Set<string>(),times=new Map(history.map(tx=>[activityID(tx),tx.createdAt]));
  const operations=[...records.operations];
  for(const op of operations){
    const display=financialDisplay(op);
    covered.add(op.id);
    // Escrow and Lightning are rendered by their own receipt paths.
    if(display.payment){
      const payment=paymentOutput(display.payment);
      rows.push({id:op.id,kind:"Ark transfer",direction:"out",amount:Number(payment.amount),status:display.status,
        backupPending:op.backupPending,txid:op.id,createdAt:times.get(op.id),entity:`financial:${op.id}:submit`});
    }else if(display.batch){
      let txid:string|undefined;
      const final=display.batchFinal;
      if(final){
        txid=financialPSBT(final.request.signedCommitmentTx??final.request.commitmentTx!).id;covered.add(txid);
        for(const exit of final.exits)covered.add(exit.outpoint.split(":")[0]);
      }
      const proof=financialPSBT(display.batch.intent.proof);
      const amount=Array.from({length:proof.outputsLength},(_,i)=>Number(proof.getOutput(i).amount??0n)).reduce((a,b)=>a+b,0);
      const native=display.batch.withdrawal?withdrawalDetails(display.batch.intent):undefined;
      rows.push({id:op.id,kind:native?"Bitcoin withdrawal":display.batch.renewal?"Ark renewal":"Bitcoin boarding",direction:native?"out":"in",
        amount:native?Number(native.amount):amount,...(native?{fee:Number(native.fee)}:{}),status:native&&display.observed?"broadcast":display.status,
        backupPending:op.backupPending,txid,createdAt:txid?times.get(txid):undefined,entity:`financial:${op.id}:boarding`});
    }
  }
  for(const tx of history){
    const txid=activityID(tx);if(!txid||covered.has(txid))continue;
    const withdrawal=tx.tag==="exit"&&tx.type===TxType.TxSent;
    rows.push({id:withdrawal?txid:`${txid}:${tx.type}`,kind:withdrawal?"Bitcoin withdrawal":"Ark transfer",direction:tx.type===TxType.TxSent?"out":"in",amount:tx.amount,
      // SDK `settled` means commitment settlement, not off-chain usability.
      // The history itself is provider observation; Home shows usable balance.
      status:"observed",createdAt:tx.createdAt,txid});
  }
  return rows;
}
const pending=(row:WalletActivity)=>["prepared","submitted","waiting"].includes(row.status);
const cursor=(row:WalletActivity)=>`${pending(row)?"1":"0"}:${String(row.createdAt??0).padStart(16,"0")}:${row.id}`;
export function activityPage(rows:WalletActivity[],before?:string,ids:string[]=[]):WalletActivityPage{
  // Compute immutable ordering keys once per row, not for every comparison.
  const keys=new Map<WalletActivity,string>(),present=new Set<string>();
  for(const row of rows){
    keys.set(row,cursor(row));
    present.add(row.id);
  }
  const sorted=[...rows].sort((a,b)=>keys.get(a)!<keys.get(b)!?1:keys.get(a)!>keys.get(b)!?-1:0),known=new Set(ids);
  const items=sorted.filter(row=>(before===undefined||cursor(row)<before)&&
    (before===undefined||!known.has(row.id))).slice(0,50);
  const shown=new Set([...known,...items.map(row=>row.id)]);
  const missing=sorted.findIndex(row=>!shown.has(row.id));
  // A changed row can cross any previously loaded cursor. Updates are selected
  // by identity from this same projection, independently of page membership.
  // Continue at the first unseen row, including a new gap above an old cursor.
  const pageIDs=new Set(items.map(row=>row.id));
  return {items,updates:rows.filter(row=>known.has(row.id)&&!pageIDs.has(row.id)),
    // This projection covers the complete snapshot, unlike the returned page.
    // SDK grouping can replace a raw transfer with its Lightning receipt.
    removed:ids.filter(id=>!present.has(id)),
    next:missing<0?undefined:missing===0?"~":cursor(sorted[missing-1])};
}
export function dispatchActivity(row:WalletActivity,dispatch?:LocalDispatch):WalletActivity{
  if(row.status!=="prepared"||!dispatch)return row;
  if(dispatch.state==="refused")return {...row,status:"cancelled"};
  return dispatch.state==="prepared"?row:{...row,status:"submitted"};
}

export function walletActivityReader(account:string,history:ReturnType<typeof arkHistory>,records:()=>ActivityRecords,wallet?:Pick<Wallet,"walletRepository">&Partial<Pick<Wallet,"indexerProvider">>,changed=()=>{}){
  type Metadata={eventID:string;observed?:string[];createdAt:number;dispatch?:LocalDispatch["state"];bitcoinStatus?:SavedRecord["bitcoinStatus"]}|undefined;
  const summary=(saved:SavedRecord|undefined):Metadata=>saved&&({eventID:saved.event.id,observed:saved.tradeObserved,createdAt:saved.event.created_at*1000,dispatch:saved.dispatch?.state,bitcoinStatus:saved.bitcoinStatus});
  // Display-only metadata, not ciphertext or financial authority. The sole local
  // writer notifies after commits, including dispatch-only changes and audits.
  const metadata=new Map<string,Metadata|Promise<Metadata>>();
  const stop=watchRecoveryRecords(account,saved=>{if(metadata.has(saved.entity))metadata.set(saved.entity,summary(saved));});
  function readMetadata(entity:string):Metadata|Promise<Metadata>{
    if(metadata.has(entity))return metadata.get(entity);
    const reading:Promise<Metadata>=recoveryRecord(account,entity).then(saved=>{
      // A newer commit can arrive while IndexedDB returns the old snapshot.
      if(metadata.get(entity)!==reading)return metadata.get(entity);
      const value=summary(saved);metadata.set(entity,value);return value;
    }).catch(error=>{if(metadata.get(entity)===reading)metadata.delete(entity);throw error;});
    metadata.set(entity,reading);return reading;
  }
  let inputs:unknown[]=[],projection:WalletActivity[]=[],closed=false;
  let tradeWork:Promise<void>|undefined,retry:ReturnType<typeof setTimeout>|undefined;
  const tradeReads=new Map<string,{spend:TradeSpend;observed:boolean;durable:boolean;attempt:number;after:number;dirty:boolean}>();
  const same=(a:TradeSpend,b:TradeSpend)=>a.id===b.id&&a.trade===b.trade&&a.inputs.length===b.inputs.length&&a.inputs.every((input,i)=>{
    const other=b.inputs[i];return input.txid===other.txid&&input.vout===other.vout&&input.script===other.script&&input.spender===other.spender;
  });
  // One background pass belongs to this Activity session. Available history
  // never awaits it; only new bindings, relevant SDK evidence or explicit refresh
  // bypass its empty/error backoff. There is no second history or financial owner.
  function reconcile(){
    if(closed||!wallet||tradeWork)return;
    clearTimeout(retry);retry=undefined;
    const pending=[...tradeReads.values()].filter(value=>!value.durable),now=Date.now(),due=pending.filter(value=>value.after<=now);
    if(!due.length){if(pending.length)retry=setTimeout(reconcile,Math.max(0,Math.min(...pending.map(value=>value.after))-now));return;}
    for(const value of due)value.dirty=false;
    tradeWork=Promise.resolve().then(async()=>{
      const batch=due.map(value=>value.spend),saved=new Map<string,Metadata>();
      for(let i=0;i<batch.length;i+=4){
        const group=batch.slice(i,i+4),reads=await Promise.allSettled(group.map(spend=>readMetadata(`trade:${spend.trade}`)));
        if(closed)return;
        for(const [index,read]of reads.entries())if(read.status==="fulfilled")saved.set(group[index].id,read.value);
      }
      if(closed)return;
      // Readable absence is distinct from a failed metadata read.
      const readable=due.filter(value=>saved.has(value.spend.id));
      const missing=readable.map(value=>value.spend).filter(spend=>!tradeReads.get(spend.id)?.observed&&!saved.get(spend.id)?.observed?.includes(spend.id));
      const scripts=[...new Set(missing.flatMap(spend=>spend.inputs.map(input=>input.script)))];
      const coins:{txid:string;vout:number;script?:string;isSpent?:boolean;spentBy?:string}[]=[];
      const matches=(spend:TradeSpend)=>spend.inputs.length>0&&spend.inputs.every(input=>coins.some(coin=>coin.txid===input.txid&&coin.vout===input.vout&&coin.script===input.script&&coin.isSpent&&(coin.spentBy===input.spender||coin.spentBy===spend.id)));
      const publish=()=>{
        if(closed)return;
        let updated=false;
        for(const value of readable){
          const spend=value.spend;if(tradeReads.get(spend.id)!==value)continue;
          const record=saved.get(spend.id),durable=record?.observed?.includes(spend.id)??false;
          if(!value.observed&&(durable||matches(spend))){value.observed=true;value.durable=durable||!record;updated=true;}
        }
        if(updated)changed(); // Publish verified facts before optional display persistence.
      };
      publish();
      for(let i=0;i<scripts.length;i+=4){
        const pages=await Promise.allSettled(scripts.slice(i,i+4).map(script=>collectScriptVtxos(wallet!.walletRepository,script)));
        if(closed)return;
        for(const page of pages)if(page.status==="fulfilled")coins.push(...page.value);
      }
      publish();
      const unseen=missing.filter(spend=>!matches(spend));
      if(unseen.length&&wallet!.indexerProvider){
        try{coins.push(...await getAllNormalizedVtxos(wallet!.indexerProvider,[...new Set(unseen.flatMap(spend=>spend.inputs.map(input=>input.script)))]));}
        catch{/* Missing or unavailable evidence remains pending. */}
      }
      if(closed)return;
      publish();
      await Promise.allSettled(readable.map(async value=>{
        const spend=value.spend,record=saved.get(spend.id);
        if(tradeReads.get(spend.id)!==value||!value.observed||value.durable||!record)return;
        await saveTradeObservation(account,`trade:${spend.trade}`,record.eventID,spend.id,()=>{
          if(closed||tradeReads.get(spend.id)!==value)throw new Error("Wallet session changed.");
        });
        value.durable=true;
      }));
    }).catch(()=>{/* Retry observations and failed display commits in this owner. */}).finally(()=>{
      tradeWork=undefined;
      if(closed)return;
      for(const value of due)if(!value.durable&&!value.dirty)value.after=Date.now()+retryDelay(value.attempt++);
      reconcile();
    });
  }
  return {async read({before,refresh,ids,tradeTxids=[],tradeSpends=[]}:ActivityRequest):Promise<WalletActivityPage>{
    if(closed)throw new Error("Wallet session changed.");
    if(refresh)history.invalidate();
    const transactions=await history.read();
    if(closed)throw new Error("Wallet session changed.");
    const current=records(),lightning=history.lightning;
    const values={operations:[...current.operations]};
    // Compare mutable financial observations; SDK receipts are projected once
    // by the same lazy history owner, with changed-ID invalidation.
    const next:unknown[]=[transactions,lightning,history.withdrawals];
    for(const op of values.operations)next.push(op.id,op.status,op.backupPending,op.stages.get("submit"),op.stages.get("boarding"),
      op.stages.get("boarding-finalize"),op.stages.has("boarding-aborted"));
    if(inputs.length!==next.length||next.some((value,i)=>value!==inputs[i])){
      const native=history.withdrawals;
      const covered=new Set([...lightning?.covered??[],...native.flatMap(row=>row.txid?[row.txid]:[])]);
      const nativeIDs=new Set(native.map(row=>row.id));
      projection=[...walletActivity(transactions.filter(tx=>!covered.has(activityID(tx))),values).filter(row=>!nativeIDs.has(row.id)),...lightning?.rows??[],...native];inputs=next;
    }
    const page=activityPage(projection,before,ids);
    const rows=[...page.items,...page.updates],resolved=new Map(rows.map(row=>[row.id,row]));
    for(let i=0;i<rows.length;i+=4)await Promise.all(rows.slice(i,i+4).map(async row=>{
      if(!row.entity||row.lightningReceiptID)return;
      const saved=await readMetadata(row.entity);
      const bitcoin=saved?.bitcoinStatus;
      const native=row.kind==="Bitcoin withdrawal"&&row.status==="broadcast"&&!!row.txid&&bitcoin?.txid===row.txid;
      resolved.set(row.id,{...dispatchActivity(row,saved?.dispatch?{state:saved.dispatch}:undefined),
        ...(native&&bitcoin?{status:bitcoin.confirmed?"confirmed" as const:"broadcast" as const}:{}),createdAt:row.createdAt??saved?.createdAt});
    }));
    if(closed)throw new Error("Wallet session changed.");
    const wanted=new Set(tradeTxids);
    const observedTransactions:{id:string;createdAt?:number}[]=transactions.filter(tx=>wanted.has(activityID(tx))).map(tx=>({id:activityID(tx),createdAt:tx.createdAt}));
    for(const operation of values.operations)if(wanted.has(operation.id)&&operation.status==="observed"&&!observedTransactions.some(row=>row.id===operation.id))observedTransactions.push({id:operation.id});
    const nextSpends=tradeSpends.filter(spend=>!observedTransactions.some(row=>row.id===spend.id));
    let newer=false;
    for(const id of tradeReads.keys())if(!nextSpends.some(spend=>spend.id===id)){tradeReads.delete(id);newer=true;}
    for(const spend of nextSpends){
      const previous=tradeReads.get(spend.id);
      if(!previous||!same(previous.spend,spend)){
        tradeReads.set(spend.id,{spend:{...spend,inputs:spend.inputs.map(input=>({...input}))},observed:false,durable:false,attempt:0,after:0,dirty:false});newer=true;
      }
      if(refresh){const value=tradeReads.get(spend.id)!;value.after=0;value.attempt=0;value.dirty=true;}
    }
    if(newer||refresh)reconcile();
    for(const value of tradeReads.values())if(value.observed)observedTransactions.push({id:value.spend.id});
    if(closed)throw new Error("Wallet session changed.");
    return {...page,observedTransactions,items:page.items.map(row=>resolved.get(row.id)!),updates:page.updates.map(row=>resolved.get(row.id)!)};
  },tradeHint(script?:string){
    for(const value of tradeReads.values())if(!script||value.spend.inputs.some(input=>input.script===script)){value.after=0;value.attempt=0;value.dirty=true;}
    reconcile();
  },close(){closed=true;clearTimeout(retry);stop();metadata.clear();tradeReads.clear();inputs=[];projection=[];}};
}

// One SDK session owns its subscription, current eligible outputs, balance reads
// and private Activity projection. Closing detaches callbacks before disposing
// the SDK; late reads can neither publish nor invalidate a replacement session.
export function observeWallet(wallet:Wallet,account:string,records:()=>ActivityRecords,
  publish:(snapshot:Awaited<ReturnType<typeof arkSnapshot>>)=>void,
  failed:()=>void,hint:(owned:boolean)=>void,swaps?:AssetSwapRepository,inputBindingsKnown=true,activityChanged=()=>{}){
  const history=arkHistory(wallet,swaps);
  let closed=false,requested=false,work:Promise<void>|undefined;
  const reader=walletActivityReader(account,history,records,wallet,()=>{if(!closed)activityChanged();});
  let coins:Awaited<ReturnType<typeof arkSnapshot>>["coins"]=[];
  let unsubscribe:(()=>void)|undefined;
  function subscribe(manager:Awaited<ReturnType<Wallet["getContractManager"]>>){
    unsubscribe=manager.onContractEvent(event=>{
      if(closed)return;
      const owned=event.type==="connection_reset"||isContractVtxoEvent(event);
      reader.tradeHint(event.type==="connection_reset"?undefined:event.contractScript);
      hint(owned);
      // Watch-only scripts can wake a swap/trade observer, but contribute no
      // owned wallet history or balance. The public SDK marks this boundary.
      if(!owned)return;
      // The SDK synchronizes before emitting owned events, including reset
      // reconciliation. Its per-contract freshness check owns any required retry.
      history.invalidate("ark");
      if(event.type==="connection_reset")history.invalidate("withdrawal");
      void refresh().catch(()=>{});
    });
  }
  // Opening/explicit refresh and SDK hints share exactly this balance path.
  function refresh(refreshHistory=false):Promise<void>{
    if(closed)return Promise.resolve();
    if(refreshHistory){history.invalidate();reader.tradeHint();}
    requested=true;
    return work??=Promise.resolve().then(async()=>{
      try{
        if(!unsubscribe){
          const manager=await wallet.getContractManager();
          if(closed)return;
          subscribe(manager);
        }
        do{
          requested=false;
          const snapshot=await arkSnapshot(wallet,inputBindingsKnown);
          if(closed)return;
          // Publish each completed valid read. Sustained hints must not starve
          // balance feedback; requested still coalesces the next fresh pass.
          coins=snapshot.coins;
          publish(snapshot);
        }while(requested);
      }catch(error){if(!closed)failed();throw error;}
      finally{work=undefined;}
    });
  }
  return {
    invalidateHistory(source?:"ark"|"lightning"|"withdrawal",id?:string){return history.invalidate(source,id);},
    refresh,
    get coins(){return coins;},
    async read(request:ActivityRequest){
      if(closed||request.account!==account)throw new Error("Wallet session changed.");
      const page=await reader.read(request);
      if(closed)throw new Error("Wallet session changed.");
      return page;
    },
    close(){
      if(closed)return;
      closed=true;coins=[];reader.close();
      unsubscribe?.();
    },
  };
}
