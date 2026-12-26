import {collectBatchRegistrations,collectScriptVtxos,getAllNormalizedVtxos,TxType,isContractVtxoEvent,type ArkTransaction,type Wallet} from "@arkade-os/sdk";
import {type AssetSwapRepository,type SwapRecord} from "@arkade-os/swap";
import type {FinancialOperation} from "./financial";
import {maintenanceContracts,maintenanceReceipt} from "./sdk-maintenance";
import {readPSBT} from "./psbt";
import {recoveryRecord,watchRecoveryRecords,saveTradeObservation,type SavedRecord} from "./recovery-store";
import {withdrawalDetails,intentBinding,type ObservedIntent} from "./withdrawal";
import {arkSnapshot,arkOnlyHistory} from "./ark";
import {lightningAttemptStatus,lightningRecordIssue} from "./types";
import {retryDelay} from "./recovery";
import type {Trade} from "../protocol";
import {tradeActivity,tradeActivityBindings,type TradeSpend} from "../trade/activity";
import {participantRole} from "../trade/lifecycle";
import {activityOrder,uncoveredActivity} from "./activity-presentation";

export type WalletActivity={id:string;kind:"Trade"|"Trade lock"|"Ark transfer"|"Lightning receive"|"Lightning send"|"Bitcoin boarding"|"Bitcoin withdrawal"|"Ark renewal";
  direction:"in"|"out";amount:number;status:"prepared"|"submitted"|"observed"|"completed"|"waiting"|"expired"|"cancelled"|"refunded"|"broadcast"|"confirmed";
  createdAt?:number;txid?:string;refundTxid?:string;lightningReceiptID?:string;fee?:number;refundedAmount?:number;address?:string;nativeIntent?:boolean;tradeID?:string;tradeStatus?:string;eventSequence?:string;net?:number;breakdown?:{
    tradeAmount:number;principal:number;deposit:number;returned:number;penalty:number;fee:number;payout:number;
    compensation?:{amount:number;received:boolean};
  }};
export type ActivityRequest={account:string;before?:string;refresh?:boolean;tradeTxids?:string[];tradeSpends?:TradeSpend[]}&(
  | {ids:string[];local?:boolean;history?:never}
  | {history:{covered:string[]};ids?:never;local?:never}
);
export type WalletActivityPage={items:WalletActivity[];updates:WalletActivity[];removed:string[];next?:string;observedTransactions?:{id:string;createdAt?:number}[]};
export type ActivityList={items:WalletActivity[];next?:string};
type ActivityRecords={operations:Iterable<Pick<FinancialOperation,"id"|"status">>};

// Wallet.getTransactionHistory always includes boarding reads and has no
// cursor. Use an Ark-only view, read batch details from local SDK intents
// and page one cached snapshot without enabling Bitcoin reads on the wallet.
export function arkHistory(wallet:Wallet,swaps?:AssetSwapRepository){
  let needsArk:"fresh"|"observed"|undefined="fresh",rows:ArkTransaction[]=[],reading:Promise<ArkTransaction[]>|undefined;
  let lightningRequest:"all"|Set<string>|undefined=swaps?"all":undefined;
  let lightning:LightningHistory|undefined;
  let intents:WalletActivity[]=[],intentRequest:"all"|Set<string>|undefined=wallet.intentRepository?"all":undefined;
  let intentEntries=new Map<string,IntentEntry>();

  return {
    get lightning(){return lightning;},
    get intents(){return intents;},
    // Contract observations and RFQ progress have different sources. Keep one
    // lazy snapshot, without rebuilding the unrelated SDK projection on a hint.
    invalidate(source?:"ark"|"lightning"|"intent",id?:string){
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
      if((source===undefined||source==="intent")&&wallet.intentRepository){
        if(!id){changed ||= intentRequest!=="all";intentRequest="all";}
        else if(intentRequest!=="all"){
          intentRequest??=new Set();changed ||= !intentRequest.has(id);intentRequest.add(id);
        }
      }
      return changed;
    },
    read(){
      if(reading)return reading;
      if(!needsArk&&!lightningRequest&&!intentRequest)return Promise.resolve(rows);
      return reading=Promise.resolve().then(async()=>{
        const readArk=needsArk,readLightning=lightningRequest,readIntents=intentRequest;
        needsArk=undefined;lightningRequest=undefined;intentRequest=undefined;
        // Join source reads even on failure, so a retry cannot race an older
        // projection. Successful work stays valid; only the failed source retries.
        const [transactions,receipts,settlements]=await Promise.allSettled([
          Promise.resolve().then(()=>readArk?arkOnlyHistory(wallet,readArk==="observed"):rows),
          Promise.resolve().then(()=>readLightning&&swaps?sdkLightningHistory(swaps,lightning,readLightning):lightning),
          Promise.resolve().then(()=>readIntents&&wallet.intentRepository?intentHistory(wallet,intentEntries,readIntents):intentEntries),
        ]);
        if(transactions.status==="fulfilled")rows=transactions.value;
        else if(readArk==="fresh"||!needsArk)needsArk=readArk;
        if(receipts.status==="fulfilled")lightning=receipts.value;
        else if(readLightning==="all")lightningRequest="all";
        else if(readLightning)for(const id of readLightning)this.invalidate("lightning",id);
        if(settlements.status==="fulfilled"){
          if(readIntents){intentEntries=settlements.value;intents=[...intentEntries.values()].map(entry=>entry.row);}
        }else {
          if(readIntents==="all")intentRequest="all";
          else if(readIntents)for(const id of readIntents)this.invalidate("intent",id);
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
  return {id:`${incoming?"lightning":"lightning-send"}:${record.id}`,lightningReceiptID:record.id,
    kind:incoming?"Lightning receive":"Lightning send",direction:incoming?"in":"out",amount:take,
    fee:give-take,createdAt:record.createdAt*1000,
    txid:incoming?record.attempts?.find(a=>a.kind==="claim")?.transaction.id:record.fundingTxid,
    refundedAmount:!incoming&&record.state==="refunded"?give:undefined,
    status:attemptStatus??(lightningRecordIssue(record)?"waiting":record.state==="settled"?"completed":record.state==="refunded"?incoming?"expired":"refunded":
      record.state==="failed"?"expired":record.fundingTxid||incoming?"waiting":"prepared")};
}

// Lazy display over the SDK's durable intents; no Bitcoin calls or new operation store.
type IntentEntry={binding:string;row:WalletActivity};
async function intentHistory(wallet:Wallet,previous:Map<string,IntentEntry>,changed:"all"|Set<string>){
  const entries=new Map(changed==="all"?undefined:previous);
  const saved=await collectBatchRegistrations(wallet.intentRepository!,changed==="all"?undefined:{proofTxIds:[...changed]});
  if(changed!=="all")for(const id of changed)entries.delete(id);
  let contracts;
  for(const intent of saved){
    const {proofTxId:id,commitmentTransactionId:txid,createdAt}=intent;
    let binding,proof;
    try{
      binding=intentBinding(intent);
      const prior=previous.get(id);
      if(prior?.binding===binding){
        if(prior.row.kind==="Bitcoin withdrawal"){
          entries.set(id,{binding,row:withdrawalRow(intent,binding,prior.row)});
          continue;
        }
        if(intent.state==="batch_succeeded"&&txid===prior.row.txid){entries.set(id,prior);continue;}
      }
      const message=JSON.parse(intent.registerProofMessage);
      if(message.type!=="register"||!Array.isArray(message.onchain_output_indexes))continue;
      const native=message.onchain_output_indexes.length;
      if(native>1||!native&&(!txid||intent.state!=="batch_succeeded"))continue;
      proof=readPSBT(intent.registerProof);
      if(proof.id!==id)continue;
      if(native){
        const terms=withdrawalDetails(proof,message.onchain_output_indexes[0]);
        entries.set(id,{binding,row:withdrawalRow(intent,binding,terms)});
        continue;
      }
    }catch{continue;}
    // Load local ownership once, only for new completed self-settlements.
    // Repository failures retry the read. A bad proof affects only its row.
    contracts??=await maintenanceContracts(wallet);
    try{
      const receipt=maintenanceReceipt(proof,contracts,intent);
      if(receipt)entries.set(id,{binding,row:{id,txid,createdAt,direction:"in",status:"observed",
        kind:receipt.boarding?"Bitcoin boarding":"Ark renewal",amount:Number(receipt.amount)}});
    }catch{}
  }
  return entries;
}
function withdrawalRow(saved:ObservedIntent,binding:string,terms:{amount:number|string;fee?:number|string;address?:string}):WalletActivity{
  const observed=saved.withdrawalObservation;
  const verified=observed?.binding===binding&&observed.txid===saved.commitmentTransactionId;
  return {id:saved.proofTxId,kind:"Bitcoin withdrawal",direction:"out",amount:Number(terms.amount),fee:Number(terms.fee),address:terms.address,
    nativeIntent:true,txid:saved.commitmentTransactionId,createdAt:saved.createdAt,
    status:verified?observed.confirmed?"confirmed":"broadcast":saved.unsubmitted===binding?"cancelled":saved.state==="waiting_to_submit"?"prepared":"submitted"};
}

const activityID=(tx:ArkTransaction)=>tx.key.arkTxid||tx.key.commitmentTxid||tx.key.boardingTxid;
export function walletActivity(history:ArkTransaction[],covered:ReadonlySet<string>=new Set()):WalletActivity[]{
  const rows:WalletActivity[]=[];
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
const pageSize=50;
function activityCursor(row:WalletActivity){
  const pending=row.status==="prepared"||row.status==="submitted"||row.status==="waiting";
  const time=String(row.createdAt??0).padStart(16,"0");
  const sequence=(row.eventSequence??"0").padStart(20,"0");
  return `${pending?"1":"0"}:${time}:${sequence}:${row.id}`;
}
function orderedActivity(rows:WalletActivity[],before?:string){
  // Compute each key once. A tied time or trade sequence still has a unique ID.
  const entries=rows.map(row=>({row,key:activityCursor(row)}));
  const selected=before===undefined?entries:entries.filter(entry=>entry.key<before);
  return selected.sort((a,b)=>a.key<b.key?1:a.key>b.key?-1:0);
}

// A one-shot reader cannot repair gaps from previously displayed IDs. Keep
// signed trades on the client. The worker filters covered transfers across the
// full SDK snapshot and sends at most one page plus a lookahead. Adding trade
// rows can only push those candidates later, so the final cut is exact.
export async function activityHistory(
  read:(request:ActivityRequest)=>Promise<{activity?:WalletActivityPage}>,
  account:string,trades:readonly Trade[],actorFor:(trade:Trade)=>string|undefined,before?:string,
):Promise<ActivityList>{
  const owned=trades.filter(trade=>participantRole(trade,actorFor(trade)));
  const {txids,spends,covered}=tradeActivityBindings(owned);
  const {activity}=await read({account,before,refresh:!before,history:{covered:[...covered]},tradeTxids:txids,tradeSpends:spends});
  if(!activity)throw new Error("Wallet activity is unavailable.");
  const projection=tradeActivity(owned,actorFor,activity.observedTransactions??[]);
  const entries=orderedActivity([...activity.items,...projection.rows],before);
  return {items:entries.slice(0,pageSize).map(entry=>entry.row).sort(activityOrder),
    next:entries.length>pageSize?entries[pageSize-1].key:undefined};
}

export function activityPage(rows:WalletActivity[],before?:string,ids:string[]=[]):WalletActivityPage{
  const sorted=orderedActivity(rows),known=new Set(ids);
  const items=sorted.filter(({key,row})=>before===undefined||key<before&&!known.has(row.id))
    .slice(0,pageSize).map(entry=>entry.row);
  const shown=new Set([...known,...items.map(row=>row.id)]);
  const missing=sorted.findIndex(({row})=>!shown.has(row.id));
  // A changed row can cross any previously loaded cursor. Updates are selected
  // by identity from this same projection, independently of page membership.
  // Continue at the first unseen row, including a new gap above an old cursor.
  const pageIDs=new Set(items.map(row=>row.id)),present=new Set(rows.map(row=>row.id));
  return {items,updates:rows.filter(row=>known.has(row.id)&&!pageIDs.has(row.id)),
    // This projection covers the complete snapshot, unlike the returned page.
    // SDK grouping can replace a raw transfer with its Lightning receipt.
    removed:ids.filter(id=>!present.has(id)),
    next:missing<0?undefined:missing===0?"~":sorted[missing-1].key};
}
export function walletActivityReader(account:string,history:ReturnType<typeof arkHistory>,records:()=>ActivityRecords,wallet?:Pick<Wallet,"walletRepository">&Partial<Pick<Wallet,"indexerProvider">>,changed=()=>{}){
  type Metadata={eventID:string;observed?:string[]}|undefined;
  const summary=(saved:SavedRecord|undefined):Metadata=>saved&&({eventID:saved.event.id,observed:saved.tradeObserved});
  // Only cache trade display observations. Never retain transaction payloads.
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
  return {async read({before,refresh,ids,history:forward,tradeTxids=[],tradeSpends=[]}:ActivityRequest):Promise<WalletActivityPage>{
    if(closed)throw new Error("Wallet session changed.");
    if(refresh)history.invalidate();
    const transactions=await history.read();
    if(closed)throw new Error("Wallet session changed.");
    const operations=[...records().operations],lightning=history.lightning,intents=history.intents;
    // Other receipts already represent these SDK transactions. An observation
    // can advance a trade without changing the underlying history rows.
    const next:unknown[]=[transactions,lightning,intents,...operations.map(op=>op.id)];
    if(inputs.length!==next.length||next.some((value,i)=>value!==inputs[i])){
      const covered=new Set(lightning?.covered);
      for(const op of operations)covered.add(op.id);
      for(const row of intents)if(row.txid)covered.add(row.txid);
      const intentIDs=new Set(intents.map(row=>row.id));
      projection=[...walletActivity(transactions,covered).filter(row=>!intentIDs.has(row.id)),...lightning?.rows??[],...intents];
      inputs=next;
    }
    const page=forward?{
      items:orderedActivity(uncoveredActivity(projection,new Set(forward.covered)),before)
        .slice(0,pageSize+1).map(entry=>entry.row),
      updates:[],removed:[],
    }:activityPage(projection,before,ids);
    const wanted=new Set(tradeTxids);
    const observedTransactions:{id:string;createdAt?:number}[]=transactions.filter(tx=>wanted.has(activityID(tx))).map(tx=>({id:activityID(tx),createdAt:tx.createdAt}));
    for(const operation of operations)if(wanted.has(operation.id)&&operation.status==="observed"&&!observedTransactions.some(row=>row.id===operation.id))observedTransactions.push({id:operation.id});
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
    const bindings=[...tradeReads.values()];
    // A one-shot reader closes after this reply. Give the current observation
    // pass a bounded chance to contribute. Live views wake on changes instead.
    if(forward&&tradeWork&&nextSpends.length){
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{await Promise.race([tradeWork,new Promise<void>(resolve=>{timer=setTimeout(resolve,250);})]);}
      finally{clearTimeout(timer);}
    }
    if(closed)throw new Error("Wallet session changed.");
    for(const value of bindings)if(value.observed&&tradeReads.get(value.spend.id)===value)
      observedTransactions.push({id:value.spend.id});
    return {...page,observedTransactions};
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
  failed:()=>void,hint:(owned:boolean)=>void,swaps?:AssetSwapRepository,activityChanged=()=>{}){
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
      if(event.type==="connection_reset")history.invalidate("intent");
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
          const snapshot=await arkSnapshot(wallet);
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
    invalidateHistory(source?:"ark"|"lightning"|"intent",id?:string){return history.invalidate(source,id);},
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
