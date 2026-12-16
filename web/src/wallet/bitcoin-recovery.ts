import type {Trade} from "../protocol";
import type {EscrowExitMaterial} from "./escrow-exit";
import {details,rulingDigest} from "../trade/model";
import {bitcoinJournalEntity, validateBitcoinBroadcast, validateBitcoinRecords, type BitcoinBroadcast} from "./bitcoin-journal";
export {validateBitcoinRecords} from "./bitcoin-journal";
import {retainedEscrowInputs} from "./escrow-reservations";
import {EsploraProvider,OnchainWallet,Transaction,TxWeightEstimator,UnilateralExit,P2A,CSVMultisigTapscript,type MnemonicIdentity,type OnchainProvider,type ExitFeeWallet,type ExecutorEvent} from "@arkade-os/sdk";
import {hex,unhex,fromBase64} from "../protocol";
import {CHAIN} from "../deployment";
import {lightningExitType,readExitPackage,verifyExitGraph,verifyBitcoinRoot,exitInputs,type ExitMaterial} from "./exit";
import type {BatchRequest} from "./boarding";
import {saveRecovery,queueRecovery,recoveryRecord,recoveryDigest,acknowledgeRecovery,localRecovery,sameRecoveryValue} from "./recovery-store";
import {decodeRecovery,type RecoveryRecord,type RecoveryHead} from "./recovery";
import type {RecoveryReplicas} from "./recovery";
import {lightningExitPolicy} from "./lightning";
import {type BitcoinDisputePackage} from "./bitcoin-dispute";
import { financialPSBT, selectedInputs} from "./psbt";
import { type FinancialOperation} from "./financial";

const raw=(value:string)=>Transaction.fromRaw(unhex(value));
export type FeeSponsorship={parent:string;child:string;fee:number;feeRate:number;inputs:string[];destination:string};
export const packageIDFor=(material:ExitMaterial)=>recoveryDigest({package:material.package,roots:material.roots});
const hasAnchor=(tx:Transaction)=>Array.from({length:tx.outputsLength},(_,i)=>tx.getOutput(i)).some(output=>hex(output.script!)===hex(P2A.script));
function feeSponsorshipParents(material: ExitMaterial, steps: ReturnType<typeof readExitPackage>["steps"]) {
 return [...new Set([...Object.values(material.roots),...steps.flatMap(step=>step.kind==="bump"?[step.parentHex]:[])]
  .map(raw).filter(hasAnchor).map(tx=>tx.id))];
}
// The SDK executor swallows status-read errors and uses block time for CSV.
// This provider-only adapter distinguishes 404 from outage and supplies the
// previous block's MTP as the BIP68 origin. It adds no wallet/Ark dependency.
export function bitcoinRecoveryProvider(url:string,abort:AbortController,fetcher:typeof fetch=fetch):OnchainProvider{
 const base=new EsploraProvider(url),origins=new Map<string,Promise<number>>();
 const request=async(path:string,missingTransaction=false)=>{
  const response=await fetcher(url.replace(/\/$/,"")+path,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(15000)])});
  if(!response.ok)throw Object.assign(new Error(`Bitcoin provider ${response.status}; recovery is paused.`),missingTransaction&&response.status===404?{status:404}:{});
  return response;
 };
 return new Proxy(base,{get(target,name){
  if(name==="findSpender")return async(id:string,index:number)=>{
    const parent=await (await request(`/tx/${id}`,true)).json();
    const address=parent.vout?.[index]?.scriptpubkey_address;
    if(!address)return;
    const history=await (await request(`/address/${encodeURIComponent(address)}/txs`)).json();
    for(const candidate of history){
      if(!/^[a-f0-9]{64}$/.test(candidate.txid)||!candidate.vin?.some((v:{txid:string;vout:number})=>v.txid===id&&v.vout===index))continue;
      const spender=raw((await (await request(`/tx/${candidate.txid}/hex`)).text()).trim());
      if(spender.id===candidate.txid&&Array.from({length:spender.inputsLength},(_,i)=>spender.getInput(i)).some(v=>hex(v.txid!)===id&&v.index===index))return spender.id;
    }
  };
  if(name==="getTxStatus"||name==="getTxOutspends")return async(txid:string)=>{
   try{
    if(name==="getTxOutspends")return await(await request(`/tx/${txid}/outspends`,true)).json();
    const status=await (await request(`/tx/${txid}/status`,true)).json();
    if(status.confirmed!==true){if(status.confirmed!==false)throw new Error("Invalid Bitcoin confirmation status.");return {confirmed:false};}
    if(!Number.isSafeInteger(status.block_height)||status.block_height<1||!/^([a-f0-9]{64})$/.test(status.block_hash))throw new Error("Bitcoin confirmation is missing its exact block.");
    let origin=origins.get(status.block_hash);
    if(!origin){origin=(async()=>{
      let block=await(await request(`/block/${status.block_hash}`)).json();
      if(block.height!==status.block_height || (block.id && block.id!==status.block_hash) || !/^[a-f0-9]{64}$/.test(block.previousblockhash)){
       // Reconcile incomplete block metadata against the canonical height index.
       const atHeight=async(height:number)=>(await(await request(`/block-height/${height}`)).text()).trim();
       const parent=await atHeight(status.block_height-1);
       if(await atHeight(status.block_height)!==status.block_hash || !/^[a-f0-9]{64}$/.test(parent))
        throw new Error("The Bitcoin explorer returned inconsistent block information. Your progress is saved. Try again after the next block.");
       block={previousblockhash:parent};
      }
      const previous=await(await request(`/block/${block.previousblockhash}`)).json();
      if(!Number.isSafeInteger(previous.mediantime)||previous.mediantime<=0||(previous.id && previous.id!==block.previousblockhash)||previous.height!==status.block_height-1)throw new Error("Bitcoin CSV origin MTP is unavailable.");
      return previous.mediantime as number;
    })();origins.set(status.block_hash,origin);}
    return {confirmed:true,blockHeight:status.block_height,blockTime:await origin};
   }catch(error){
    if((error as {status?:number}).status!==404)abort.abort(error);
    throw error;
   }
  };
  const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
 }});
}

type Options={account:string;key:Uint8Array;replicas:RecoveryReplicas;material:ExitMaterial;feeWallet:OnchainWallet;
 provider:OnchainProvider;abort:AbortController;feeRate:number;maxFee:number;authority:(transactions?:readonly Transaction[])=>Promise<void>;progress:(event:ExecutorEvent & {remainingMinutes?:number;remainingBlocks?:number})=>void;
 records?:Map<string,RecoveryHead>;
 boardingInput?:boolean;
 activeReader?:()=>RecoveryReplicas|undefined;
 sponsorships?:string[];
 // Optional explicit scope across several saved graphs; never inferred from
 // trade state or used as a production automatic funding allowance.
 feeBudget?:{id:string;limit:number};
 checkpoint?:{retryUnavailable:AbortSignal};
 plannedFee?:{inputs:string[];sign:()=>Promise<string>};
 verifyFee?:(child:string,prevouts:Record<string,string>)=>Promise<void>;
 feeReview?:string[];
 lightning?:{identity:MnemonicIdentity}};

export type BitcoinDisputePreparation={id:string;trade:Trade;parent:string;child:string;feeSats:number;feeRate:number;feeAddress:string;
 feeRoots:Record<string,string>;materials:EscrowExitMaterial[];peer?:string;ancestors?:{feeSats:number;children:string[];budget:{id:string;limit:number}}};
export const preparationID=(p:BitcoinDisputePreparation)=>recoveryDigest({trade:p.trade.id,generation:details(p.trade).generation,ruling:rulingDigest(details(p.trade).ruling!),parent:p.parent,child:p.child,feeSats:p.feeSats,feeRate:p.feeRate,feeAddress:p.feeAddress,materials:p.materials,feeRoots:p.feeRoots});

export async function feeRecords(account:string,key:Uint8Array,destination:string){
 const values:BitcoinBroadcast[]=[];
 for(const saved of await localRecovery(account))if(saved.entity.startsWith("bitcoin:")||saved.entity.startsWith("bitcoin-outcome:")||saved.entity.startsWith("bitcoin-preparation:")){
  const record=decodeRecovery(key,saved.event,saved.parts),value=record.payload as BitcoinBroadcast;
  if(saved.entity.startsWith("bitcoin-preparation:")){
   if(record.payload.kind==="bitcoin-dispute-review"||record.payload.kind==="bitcoin-dispute-signature")continue;
   const plan=record.payload.preparation as BitcoinDisputePreparation;
   if(record.payload.kind!=="bitcoin-dispute-preparation"||!plan||saved.entity!==`bitcoin-preparation:${plan.trade.id}`||plan.id!==preparationID(plan))throw new Error("The saved unilateral exit fee details are incomplete.");
   values.push({kind:"bitcoin-broadcast",outpoint:plan.materials[0].outpoint,packageID:plan.id,parent:financialPSBT(plan.parent).hex,child:plan.child,fee:plan.feeSats,feeRate:plan.feeRate,destination:plan.feeAddress});
   continue;
  }
  if(saved.entity.startsWith("bitcoin-outcome:")){
   if(record.payload.kind!=="bitcoin-dispute-delivery")continue;
   const pkg=record.payload.package as BitcoinDisputePackage,packageID=pkg&&recoveryDigest(pkg);
   if(!pkg||pkg.format!=="arket.bitcoin-dispute.v1"||record.revision!==1||record.parent!==null||saved.entity!==`bitcoin-outcome:${pkg.trade}:${packageID}`||!pkg.materials?.[0])
    throw new Error("The saved unilateral exit fee reservations are incomplete. Check your backups and try again.");
   const retained:BitcoinBroadcast={kind:"bitcoin-broadcast",outpoint:pkg.materials[0].outpoint,packageID:packageID!,parent:pkg.parent,child:pkg.child,
    fee:pkg.feeSats,feeRate:pkg.feeRate,destination:pkg.feeAddress};
   validateBitcoinBroadcast(retained);
   // Even an absent recipient retains the exact conflicting spends. Ownership
   // still comes from the SDK; these public bindings supply exclusions only.
   values.push(retained);
   continue;
  }
  validateBitcoinRecords(new Map([[saved.entity,{record}]]),destination);
  values.push(value);
 }
 return values;
}

export async function checkRetainedBitcoinInputs(account:string,key:Uint8Array,destination:string,transactions:Transaction[]){
 const retained=await feeRecords(account,key,destination),spends=new Map<string,Set<string>>();
 for(const value of retained)for(const tx of [raw(value.parent),raw(value.child)])for(let i=0;i<tx.inputsLength;i++){
  const input=tx.getInput(i),point=`${hex(input.txid!)}:${input.index}`,ids=spends.get(point)??new Set<string>();
  ids.add(tx.id);spends.set(point,ids);
 }
 for(const tx of transactions)for(let i=0;i<tx.inputsLength;i++){
  const input=tx.getInput(i),ids=spends.get(`${hex(input.txid!)}:${input.index}`);
  if(ids&&[...ids].some(id=>id!==tx.id))throw new Error("Bitcoin recovery inputs are reserved by another retained transaction. Keep both exact packages.");
 }
}
function packageFees(values:BitcoinBroadcast[],material:ExitMaterial){
 const id=packageIDFor(material),retained=values.filter(value=>value.packageID===id);
 if(retained.some(value=>value.outpoint!==material.outpoint))throw new Error("Bitcoin recovery fee journal output differs.");
 return retained;
}
type SavedFeeSponsorship = FeeSponsorship & {outpoint: string; packageID: string};

function feeSponsorships(records: BitcoinBroadcast[]): SavedFeeSponsorship[] {
 return records.filter(value=>value.sponsorship).map(value=>{
  const child=raw(value.child);
  return {packageID:value.packageID,outpoint:value.outpoint,parent:raw(value.parent).id,child:child.id,fee:value.fee,feeRate:value.feeRate,destination:value.destination,
   inputs:Array.from({length:child.inputsLength},(_,i)=>{const input=child.getInput(i);return `${hex(input.txid!)}:${input.index}`;})};
 });
}
export async function checkBitcoinInputs(provider:OnchainProvider,tx:Transaction,packageParent?:Transaction){
 for(let i=0;i<tx.inputsLength;i++){
  const input=tx.getInput(i),id=hex(input.txid!);if(packageParent?.id===id)continue;
  const spend=(await provider.getTxOutspends(id))[input.index!];
  if(!spend)throw new Error("Bitcoin input spend status is incomplete.");
  if(!spend.spent||spend.txid===tx.id)continue;
  if(spend.txid)throw new Error("Bitcoin recovery input is already spent by another transaction.");
  try{await provider.getTxStatus(tx.id);}
  catch(error){
   if((error as {status?:number}).status!==404)throw error;
   throw new Error("Bitcoin reports this input as spent. The saved transaction could not be verified.");
  }
 }
}
export async function checkSponsorshipInputs(provider:OnchainProvider,parent:Transaction,child:Transaction){
 // SDK bumpAnchor always creates a v3 child. Bitcoin Core's TRUC policy
 // requires a v3 unconfirmed parent and confirmed remaining inputs:
 // https://github.com/bitcoin/bitcoin/blob/master/src/policy/truc_policy.h
 if(parent.version!==3||parent.vsize>10000||child.version!==3)throw new Error("The SDK's v3 fee child requires a saved v3 parent within relay limits; existing signatures cannot be replaced.");
 for(const [tx,start]of [[parent,0],[child,1]] as const)for(let i=start;i<tx.inputsLength;i++){
  if(!(await provider.getTxStatus(hex(tx.getInput(i).txid!))).confirmed)throw new Error("Fee sponsorship waits for the parent's ancestors and other fee inputs to confirm.");
 }
}

// A single wallet writer may receive overlapping explicit recovery requests.
// Serialize selection through the strict local save (not relay waits), so no
// two SDK children can reserve one fee coin. Failed backups retain reservations.
const feeReservations=new Map<string,Promise<unknown>>();
export async function feeChild(o:Options,parent:string,manual=false){
 const previous=feeReservations.get(o.account)??Promise.resolve();
 const preparation=previous.catch(()=>{}).then(()=>prepareFeeChild(o,parent,manual));
 feeReservations.set(o.account,preparation);
 let value:BitcoinBroadcast;
 try{value=await preparation;}finally{if(feeReservations.get(o.account)===preparation)feeReservations.delete(o.account);}
 const record=(await recoveryRecord(o.account,bitcoinJournalEntity(value.packageID,raw(parent).id)))!;
 await checkRetainedBitcoinInputs(o.account,o.key,o.feeWallet.address,[raw(value.parent),raw(value.child)]);
 o.abort.signal.throwIfAborted();
 await o.replicas.checkpoint(record.event,record.parts,o.checkpoint);await acknowledgeRecovery(o.account,record.entity,record.event.id);
 o.abort.signal.throwIfAborted();await o.authority();o.abort.signal.throwIfAborted();
 return value;
}
export function reservedFeeCoins(walletFees: Awaited<ReturnType<typeof feeRecords>>) {
 return new Set(walletFees.flatMap(value=>{
   const child=raw(value.child);return Array.from({length:child.inputsLength-1},(_,i)=>{const input=child.getInput(i+1);return `${hex(input.txid!)}:${input.index}`;});
  }));
}

async function reviewFeeBalance(records: BitcoinBroadcast[], feeWallet: OnchainWallet) {
 const reserved = reservedFeeCoins(records);
 const coins=await feeWallet.getCoins();
 let availableCoinCount=0;
 const balance=coins.reduce((balance,coin)=>{
  if(reserved.has(`${coin.txid}:${coin.vout}`)) balance.reserved+=coin.value;
  else if(coin.status.confirmed){balance.confirmed+=coin.value;availableCoinCount++;}
  else balance.pending+=coin.value;
  return balance;
 },{confirmed:0,pending:0,reserved:0});
 const pendingTxids=coins.filter(coin=>!coin.status.confirmed&&!reserved.has(`${coin.txid}:${coin.vout}`)).map(coin=>coin.txid);
 return {availableCoinCount,balance:pendingTxids.length?{...balance,pendingTxids:[...new Set(pendingTxids)]}:balance};
}
// A quote is actionable only while the saved final payment is still possible.
export async function sweepSpendIssue(material:ExitMaterial,provider:OnchainProvider){
 const sweep=readExitPackage(material).steps.find(step=>step.kind==="sweep");
 for(const input of exitInputs(material)){
  const [parent,vout]=input.outpoint.split(":");
  const index=Number(vout);
  try{await provider.getTxStatus(parent);}
  catch(error){if((error as {status?:number}).status===404)continue;throw error;}
  const spend=(await provider.getTxOutspends(parent))[index];
  if(!spend)throw new Error("Bitcoin could not verify the saved output. Check again before continuing.");
  if(!spend.spent||(sweep&&spend.txid===sweep.txid))continue;
  if(spend.txid)return {message:"This output is already spent by another transaction. The saved payment cannot be sent. Keep your remaining fee balance.",txid:spend.txid};
  if(sweep)try{await provider.getTxStatus(sweep.txid);continue;}
  catch(error){if((error as {status?:number}).status!==404)throw error;}
  const finder=provider as OnchainProvider & {findSpender?:(id:string,index:number)=>Promise<string|undefined>};
  const spender=await finder.findSpender?.(parent,index);
  if(sweep&&spender===sweep.txid)continue;
  if(spender)return {message:"Another transaction spent this output. Adding fees cannot complete this recovery.",txid:spender};
  return {message:"Bitcoin reports this output as spent. The explorer could not identify the spender or verify your saved payment. Check the output before adding fees.",txid:parent};
 }
}
// A retained Ark output can already have been replaced by an Ark settlement
// before its Bitcoin ancestry is published. Offline recovery still uses Bitcoin.
export async function settledArkIssue(material:ExitMaterial,arkURL:string,signal:AbortSignal,provider:OnchainProvider){
 if(material.kind!=="exit"||material.source==="boarding"||material.claim)return;
 const url=new URL("v1/indexer/vtxos",arkURL.replace(/\/?$/,"/"));
 url.searchParams.set("outpoints",material.outpoint);
 try{
  const response=await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(3000)])});
  if(!response.ok)return;
  const body=await response.json();
  for(const coin of body.vtxos??[]){
   if(coin.outpoint?.txid+":"+coin.outpoint?.vout===material.outpoint&&coin.script===material.script&&Number(coin.amount)===material.value&&
      coin.isSpent===true&&/^[0-9a-f]{64}$/.test(coin.settledBy)){
    const sweep=readExitPackage(material).steps.find(step=>step.kind==="sweep");
    if(sweep)try{await provider.getTxStatus(sweep.txid);return;}catch(error){if((error as {status?:number}).status!==404)throw error;}
    return {message:"Ark reports that this saved output was already settled. Check your current Ark wallet balance before selecting another output.",txid:coin.settledBy};
   }
  }
 }catch(error){if(signal.aborted)throw error;}
}
export async function quoteExitFees(material:ExitMaterial,provider:OnchainProvider,rate:number,records:BitcoinBroadcast[],feeWallet:OnchainWallet,manualParent?:string){
 const pkg=readExitPackage(material),retained=packageFees(records,material);
 const parents=new Map(pkg.steps.flatMap(step=>step.kind==="bump"?[[step.parentTxid,step.parentHex] as const]:[]));
 if(manualParent && material.roots[manualParent])parents.set(manualParent,material.roots[manualParent]);
 const history=new Map<string,"broadcast"|"confirmed">();
 async function observed(id:string){
  try{
   const status=await provider.getTxStatus(id);
   history.set(id,status.confirmed?"confirmed":"broadcast");
   return status;
  }catch(error){if((error as {status?:number}).status!==404)throw error;}
 }
 for(const record of retained){
  await observed(raw(record.parent).id);
  await observed(raw(record.child).id);
 }
 const sizes:number[]=[];
 for(const [id,encoded] of parents){
  if(manualParent && id!==manualParent || retained.some(record=>raw(record.parent).id===id))continue;
  const status=await observed(id);
  if(status && (status.confirmed || !manualParent))continue;
  const tx=raw(encoded);
  const size=tx.isFinal?tx.vsize:tx.unsignedTx.length+Math.ceil(tx.inputsLength*17);
  sizes.push(size);
 }
 // Only transactions that still need sponsorship require a fee-wallet read.
 const funding=sizes.length?await reviewFeeBalance(records,feeWallet):undefined;
 const availableCoinCount=funding?.availableCoinCount??0;
 // Include one possible top-up input. The SDK caps an anchor child at 1000 vB.
 const estimator=TxWeightEstimator.create().addP2AInput().addP2TROutput();
 let childSize=0;
 for(let i=0;i<Math.max(2,availableCoinCount+1);i++){
  const size=Number(estimator.addKeySpendInput(true).vsize().value);
  if(size>1000)break;
  childSize=size;
 }
 const remaining=sizes.reduce((sum,size)=>sum+Math.ceil(rate*(size+childSize)),0);
 const retainedFee=retained.reduce((total,record)=>total+record.fee,0);
 return {remaining,count:sizes.length,feeBalance:funding?.balance,limit:retainedFee+remaining,retained:retainedFee,transactions:Array.from(history,([txid,status])=>({txid,status}))};
}

export async function readBitcoinFees(account: string, key: Uint8Array, wallet: OnchainWallet) {
  const records = await feeRecords(account, key, wallet.address);
  return {
    sponsorships: feeSponsorships(records),
    records,
    balance: () => reviewFeeBalance(records,wallet).then(value=>value.balance).catch(()=>undefined),
  };
}

// Quote one new Taproot deposit plus the largest available coins. The pinned
// SDK keeps at least 546 sats as change and limits the fee child to 1000 vB.
export function estimateFeeTopUp(parentVsize:number,anchor:number,feeRate:number,confirmed:number[],feeLimit=Infinity){
 const estimator=TxWeightEstimator.create().addP2AInput().addP2TROutput().addKeySpendInput(true);
 const coins=[...confirmed].sort((a,b)=>b-a);
 let available=0, best=Infinity;
 for(let i=0;i<=coins.length;i++){
  const size=Number(estimator.vsize().value);
  if(size>1000)break;
  const fee=Math.ceil(Math.max(feeRate,OnchainWallet.MIN_FEE_RATE)*(parentVsize+size));
  if(fee>feeLimit)break;
  // A standard Taproot deposit must itself be at least 330 sats.
  best=Math.min(best,Math.max(330,fee+546-anchor-available));
  if(i<coins.length){available+=coins[i];estimator.addKeySpendInput(true);}
 }
 if(!Number.isFinite(best))throw new Error("Bitcoin network fees exceed the remaining fee limit. Try again when fees fall.");
 return best;
}

type FeeShortfall={confirmed:number;pending:number;reserved:number;topUp:number;pendingTxids:string[]};
export class FeeFundingRequired extends Error {
 constructor(readonly feeShortfall:FeeShortfall,readonly allocatedFees:number,readonly completed=0){
  const {confirmed,pending,reserved}=feeShortfall;
  super(`Insufficient funds for the Bitcoin network fee. Available: ${confirmed} confirmed sats. Awaiting confirmation: ${pending} sats. Reserved for saved fee transactions: ${reserved} sats. ${pending ? "Wait for the pending payment to confirm, then retry." : "Send a separate Bitcoin payment to the fee funding address shown here. Once it confirms, retry."} Use the same saved output and fee budget.`);
 }
}

// Use the same snapshot for SDK selection and the minimum deposit. A second
// read could count an incoming transaction twice or include reserved change.
export async function bumpFeeAnchor(wallet:OnchainWallet,parent:string,rate:number,reserved:ReadonlySet<string>,
 {allocated=0,remaining=Infinity,completed=0}:{allocated?:number;remaining?:number;completed?:number}={}){
 const coins=await wallet.getCoins();
 const available=coins.filter(coin=>!reserved.has(`${coin.txid}:${coin.vout}`));
 const confirmed=available.filter(coin=>coin.status.confirmed);
 const eligible=Object.create(wallet) as OnchainWallet;
 eligible.getCoins=async()=>confirmed;
 try{return await eligible.bumpAnchor(parent,rate);}
 catch(error){
  if(!(error instanceof Error)||(error.message!=="Insufficient funds"&&!/^fee child needs .*over the 1000 vB TRUC limit/.test(error.message)))throw error;
  const tx=raw(parent);
  const anchor=Array.from({length:tx.outputsLength},(_,i)=>tx.getOutput(i)).find(output=>hex(output.script!)===hex(P2A.script));
  if(!anchor)throw error;
  const topUp=estimateFeeTopUp(tx.vsize,Number(anchor.amount),rate,confirmed.map(coin=>coin.value),remaining);
  const pending=available.filter(coin=>!coin.status.confirmed);
  const sum=(items:typeof coins)=>items.reduce((total,coin)=>total+coin.value,0);
  throw new FeeFundingRequired({confirmed:sum(confirmed),pending:sum(pending),reserved:sum(coins)-sum(available),topUp,
    pendingTxids:[...new Set(pending.map(coin=>coin.txid))]},allocated,completed);
 }
}

async function prepareFeeChild(o:Options,parent:string,manual=false){
 const {account,key,provider}=o,destination=o.feeWallet.address,id=raw(parent).id;
 o.abort.signal.throwIfAborted();await o.authority();o.abort.signal.throwIfAborted();
 const walletFees=await feeRecords(account,key,destination);
 let material=o.material;
 const shared=walletFees.find(value=>value.parent===parent&&value.budget?.id===o.feeBudget?.id&&o.feeReview?.includes(raw(value.child).id));
 if(shared&&shared.packageID!==packageIDFor(material)){
  const original=[...o.records?.values()??[]].flatMap(({record})=>[record.payload,...Array.isArray(record.payload.exits)?record.payload.exits:[]])
   .find(value=>(value.kind==="escrow"||value.kind==="exit")&&value.outpoint===shared.outpoint&&packageIDFor(value as ExitMaterial)===shared.packageID);
  if(!original)throw new Error("Restore the original shared-root fee package before execution.");material=original as ExitMaterial;
 }
 const packageID=packageIDFor(material),entity=bitcoinJournalEntity(packageID,id),saved=await recoveryRecord(account,entity);let value:BitcoinBroadcast;
 if(walletFees.some(value=>raw(value.parent).id===id&&value.packageID!==packageID))
  throw new Error("Bitcoin recovery already retains a fee child for this parent. Keep its exact package; replacement is not authorized.");
 if(saved){
  const record=decodeRecovery(key,saved.event,saved.parts);value=record.payload as BitcoinBroadcast;
  validateBitcoinRecords(new Map([[entity,{record}]]),destination);
  if(value.parent!==parent||value.outpoint!==material.outpoint||value.packageID!==packageID)throw new Error("Bitcoin recovery must resume the exact saved fee child.");
  if(JSON.stringify(value.budget)!==JSON.stringify(o.feeBudget))throw new Error("Saved Bitcoin fee budget cannot change across retry or restore.");
  if(manual&&!value.sponsorship)throw new Error("A fee child already exists. Preserve it; the pinned SDK has no public RBF replacement API.");
  if(!manual&&value.sponsorship&&!o.sponsorships?.includes(raw(value.child).id))throw new Error("Review and approve the exact saved fee sponsorship before execution.");
 }else{
  if(o.feeReview)throw new Error("This ancestor fee child was not included in the exact review.");
  await checkBitcoinInputs(provider,raw(parent));
  const reserved=reservedFeeCoins(walletFees);
  if(o.plannedFee?.inputs.some(input=>reserved.has(input)))throw new Error("A saved payment already uses these fee funds.");
  const allocated=packageFees(walletFees,material).reduce((sum,record)=>sum+record.fee,0);
  const budget=o.feeBudget;
  const scoped=budget?walletFees.filter(item=>item.budget?.id===budget.id):[];
  const remaining=budget?budget.limit-scoped.reduce((sum,item)=>sum+item.fee,0):Infinity;
  const [original,child]=o.plannedFee?[parent,await o.plannedFee.sign()]:await bumpFeeAnchor(o.feeWallet,parent,o.feeRate,reserved,{allocated,remaining,completed:scoped.length});
  if(original!==parent)throw new Error("SDK fee child changed its saved parent.");
  value={kind:"bitcoin-broadcast",outpoint:material.outpoint,packageID,parent,child,fee:0,feeRate:o.feeRate,destination,
    ...(o.feeBudget?{budget:o.feeBudget}:{}),...(manual?{sponsorship:true as const}:{})};
 }
 const tx=raw(value.child);let inputs=0n;const prevouts:Record<string,string>={};
 if(o.feeReview&&!o.feeReview.includes(tx.id))throw new Error("Bitcoin ancestor fee differs from its exact review.");
 for(let i=0;i<tx.inputsLength;i++){
  const input=tx.getInput(i),parentTx=hex(input.txid!)===id?raw(parent):Transaction.fromRaw(await provider.getRawTransaction(hex(input.txid!)));
  if(parentTx.id!==hex(input.txid!))throw new Error("Bitcoin fee prevout identity differs.");
  prevouts[parentTx.id]=parentTx.hex;
  const output=parentTx.getOutput(input.index!);
  if(i>0&&hex(output.script!)!==hex(o.feeWallet.onchainP2TR.script!))throw new Error("Bitcoin fee input is not owned by this wallet.");
  inputs+=output.amount!;
 }
 if(Array.from({length:tx.outputsLength},(_,i)=>tx.getOutput(i)).some(output=>hex(output.script!)!==hex(o.feeWallet.onchainP2TR.script!)))throw new Error("Bitcoin fee change destination differs.");
 const fee=Number(inputs-Array.from({length:tx.outputsLength},(_,i)=>tx.getOutput(i).amount!).reduce((a,b)=>a+b,0n));
 if(saved&&fee!==value.fee)throw new Error("Saved Bitcoin recovery fee differs from its exact prevouts.");
 value.fee=fee;validateBitcoinBroadcast(value);
 // SDK Transaction.vsize rejects the intentionally witnessless P2A input.
 // Its public estimator covers precisely this SDK anchor + key-spend child.
 const estimator=TxWeightEstimator.create().addP2AInput();
 for(let i=1;i<tx.inputsLength;i++)estimator.addKeySpendInput(tx.getInput(i).finalScriptWitness?.[0]?.length===64);
 for(let i=0;i<tx.outputsLength;i++)estimator.addOutputScript(tx.getOutput(i).script!);
 if(value.sponsorship){
  if(Number(estimator.vsize().value)>1000)throw new Error("The SDK fee child exceeds the unconfirmed relay size limit.");
  await checkSponsorshipInputs(provider,raw(parent),tx);
 }
 if(value.fee<Math.ceil(o.feeRate*(raw(parent).vsize+Number(estimator.vsize().value))))throw new Error("Saved fee child is below the current estimate. Retain its bytes; the pinned SDK has no public RBF replacement API.");
 const retained=packageFees(walletFees,material);
 if(retained.reduce((sum,item)=>sum+item.fee,0)+(saved?0:fee)>o.maxFee)throw new Error("Bitcoin recovery exceeds the approved additional fee budget.");
 if(o.feeBudget){
  const scoped=walletFees.filter(value=>value.budget?.id===o.feeBudget!.id);
  if(scoped.some(value=>value.budget!.limit!==o.feeBudget!.limit)||scoped.reduce((sum,value)=>sum+value.fee,0)+(saved?0:fee)>o.feeBudget.limit)
    throw new Error("Bitcoin recovery exceeds the exact cumulative fee budget; retained children still count.");
 }
 await checkBitcoinInputs(provider,tx,raw(parent));
 await o.verifyFee?.(value.child,prevouts);
 if(!saved){await checkRetainedBitcoinInputs(account,key,destination,[raw(parent),tx]);
  o.abort.signal.throwIfAborted();await queueRecovery(account,key,entity,value,false,()=>o.abort.signal.throwIfAborted());}
 return value;
}
function materialRecord(records:Map<string,RecoveryHead>|undefined,material:ExitMaterial){
 const digest=recoveryDigest(material);
 return [...records?.values()??[]].find(({record})=>{
  const candidates=[record.payload,...(Array.isArray(record.payload.exits)?record.payload.exits:[])];
  return candidates.some(value=>value&&typeof value==="object"&&value.outpoint===material.outpoint&&recoveryDigest(value)===digest);
 });
}
async function signedRoot(o:Options,id:string){
 const {material,provider}=o,source=material.roots[id];
 if(!source)throw new Error("Bitcoin root is outside the selected saved package.");
  const packageRecord=materialRecord(o.records,material);
  if(!packageRecord)throw new Error("Unpublished Bitcoin root needs its authenticated saved exit package.");
  const backups=new Set([packageRecord]);let signed=raw(source);
  if(!signed.isFinal)for(const saved of o.records?.values()??[]){
    const {record}=saved;
    if(record.payload.stage!=="boarding-finalize")continue;
    try{
     const request=record.payload.request as BatchRequest,encoded=request.signedCommitmentTx??request.commitmentTx;
     if(!encoded)continue;
     const candidate=Transaction.fromPSBT(fromBase64(encoded));
     if(candidate.id!==id)continue;
     if(!candidate.isFinal)candidate.finalize();signed=candidate;backups.add(saved);break;
    }catch{/* Missing operator/participant signatures cannot be reconstructed. */}
  }
  if(!signed.isFinal)throw new Error("Bitcoin commitment root is not published and its fully signed source is unavailable. Retain the exact operation and original input recovery material; missing signatures cannot be reconstructed.");
  if(signed.inputsLength<1||signed.inputsLength>100)throw new Error("Bitcoin root exceeds the supported recovery input limit.");
  if(signed.id!==id||hex(signed.unsignedTx)!==hex(raw(source).unsignedTx))throw new Error("Bitcoin root differs from the exact saved package.");
  const prevouts:Record<string,string>={};
  for(let i=0;i<signed.inputsLength;i++){
   const parent=hex(signed.getInput(i).txid!);
   if(!prevouts[parent])prevouts[parent]=hex(await provider.getRawTransaction(parent));
  }
  await verifyBitcoinRoot(signed.hex,prevouts,o.feeWallet.address);
  const inputValue=Array.from({length:signed.inputsLength},(_,i)=>signed.getInput(i)).reduce((sum,input)=>sum+raw(prevouts[hex(input.txid!)]).getOutput(input.index!).amount!,0n);
  const fee=inputValue-Array.from({length:signed.outputsLength},(_,i)=>signed.getOutput(i).amount!).reduce((a,b)=>a+b,0n);
 return {signed,fee,backups};
}
export async function prepareFeeSponsorship(o:Options,parentID:string){
 const pkg=await verifyExitGraph(o.material);
 if(pkg.sweepAddress!==o.feeWallet.address||!Number.isSafeInteger(o.maxFee)||o.maxFee<0||!Number.isFinite(o.feeRate)||o.feeRate<1||o.feeRate>1000)
  throw new Error("Fee sponsorship needs the exact wallet destination, current fee rate and explicit fee limit.");
 // Do not reserve fee coins for a graph that already needs unsupported sweep
 // replacement. Sponsoring an ancestor cannot raise the terminal sweep's fee.
 for(const step of pkg.steps)if(step.kind==="sweep"){
  const sweep=raw(step.hex);
  if(o.material.value-Number(sweep.getOutput(0).amount)<Math.ceil(o.feeRate*sweep.vsize))throw new Error("The saved sweep needs fee replacement first; ancestor sponsorship cannot change its fixed fee.");
 }
 const source=materialRecord(o.records,o.material);
 if(!source)throw new Error("Fee sponsorship needs its authenticated saved exit package.");
 const backups=new Set([source]);let parent:string;
 if(o.material.roots[parentID]){
  const root=await signedRoot(o,parentID);parent=root.signed.hex;for(const head of root.backups)backups.add(head);
 }
 else{
  const step=pkg.steps.find(step=>step.kind==="bump"&&step.parentTxid===parentID);
  if(step?.kind!=="bump")throw new Error("Fee sponsorship parent is outside the selected saved graph.");
  parent=step.parentHex;
 }
 if(!hasAnchor(raw(parent)))throw new Error("The saved parent has no P2A anchor. The pinned SDK cannot sponsor it or replace its signatures through a public API.");
 if(raw(parent).version!==3)throw new Error("The SDK's v3 fee child requires a saved v3 parent; existing signatures cannot be replaced.");
 try{if((await o.provider.getTxStatus(parentID)).confirmed)throw new Error("This Bitcoin parent is already confirmed; no sponsorship is needed.");}
 catch(error){if((error as {status?:number}).status!==404)throw error;}
 const heads=[...backups];
 for(let i=0;i<heads.length;i+=4)await Promise.all(heads.slice(i,i+4).map(head=>o.replicas.checkpoint(head.event,head.parts)));
 await feeChild(o,parent,true);
 const fees = await readBitcoinFees(o.account, o.key, o.feeWallet);
 const packageID = packageIDFor(o.material);
 const sponsorships = fees.sponsorships.filter(value => value.packageID === packageID && value.outpoint === o.material.outpoint);
 return { sponsorships, feeBalance: await fees.balance() };
}

// One exact review for an exceptional multi-package recovery. Only fee
// CONSTRUCTION may read authenticated future prevouts from the saved graph.
// Execution always uses the original live provider and its spend/maturity checks.
export async function exitFeeParents(o:Omit<Options,"material">,items:ExitMaterial[],retained:ReadonlyMap<string,BitcoinBroadcast>){
 if(!items.length||items.length>3)throw new Error("Select at most three exact saved inputs and an explicit total fee limit.");
 const known=new Map<string,Transaction>(),parents=new Map<string,ExitMaterial>();
 // Only this construction pass shares status observations. Only a provider
 // 404 authorizes use of an unpublished transaction from the verified graph.
 const statuses=new Map<string,boolean|undefined>();
 async function status(id:string){
  if(!statuses.has(id)){
   try{statuses.set(id,(await o.provider.getTxStatus(id)).confirmed===true);}
   catch(error){if((error as {status?:number}).status!==404)throw error;statuses.set(id,undefined);}
  }
  return statuses.get(id);
 }
 function include(id:string,material:ExitMaterial){
  // Prefer the first signed lock unless this exact parent already belongs
  // to a different saved escrow. Check its package before using its change.
  if(!parents.has(id)||retained.get(id)?.outpoint===material.outpoint)parents.set(id,material);
 }
 const standaloneRoots:string[]=[];
 let fixedFees=0;
 const remember=(tx:Transaction)=>{
  const previous=known.get(tx.id);
  if(previous&&hex(previous.unsignedTx)!==hex(tx.unsignedTx))throw new Error("Saved fee ancestry conflicts.");
  if(!previous||!previous.isFinal)known.set(tx.id,tx);
 };
 for(const material of items){
  const graph=await verifyExitGraph(material);o.abort.signal.throwIfAborted();
  if(graph.sweepAddress!==o.feeWallet.address)throw new Error("Fee funding must use this executor's saved wallet destination.");
  for(const [id,source]of Object.entries(material.roots)){
   remember(raw(source));
   if(statuses.has(id)){
    if(parents.has(id))include(id,material);
    continue;
   }
   if(await status(id)===undefined){
    const root=await signedRoot({...o,material},id);remember(root.signed);fixedFees+=Number(root.fee);
    if(root.fee<BigInt(Math.ceil(o.feeRate*root.signed.vsize))){
     if(!hasAnchor(root.signed))throw new Error("Saved root requires unsupported fee replacement. Retain its exact bytes.");
     include(id,material);
    }else standaloneRoots.push(root.signed.hex);
   }
  }
  for(const step of graph.steps)if(step.kind==="bump"){
   const tx=raw(step.parentHex);remember(tx);include(tx.id,material);
  }
 }
 if(parents.size>128||fixedFees>o.maxFee)throw new Error("The selected recovery exceeds its bounded package/fee limit.");
 const construction=new Proxy(o.provider,{get(target,name){
  if(name==="getRawTransaction")return async(id:string)=>known.has(id)&&await status(id)===undefined?unhex(known.get(id)!.hex):o.provider.getRawTransaction(id);
  if(name==="getTxOutspends")return async(id:string)=>known.has(id)&&await status(id)===undefined?Array.from({length:known.get(id)!.outputsLength},()=>({spent:false})):o.provider.getTxOutspends(id);
  if(name==="broadcastTransaction")return async()=>{throw new Error("Fee preparation cannot broadcast Bitcoin.");};
  const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
 }});
 // An anchor spend is also the source of the next fee. Order shared
 // ancestry before linking change, otherwise the handoff could contain a cycle.
 const ordered:{parent:Transaction;material:ExitMaterial}[]=[],seen=new Set<string>(),visiting=new Set<string>();
 function add(id:string){
  if(seen.has(id)||!known.has(id))return;
  if(visiting.has(id))throw new Error("Unilateral exit dependencies conflict.");
  visiting.add(id);
  const tx=known.get(id)!;
  for(let i=0;i<tx.inputsLength;i++)add(hex(tx.getInput(i).txid!));
  visiting.delete(id);seen.add(id);
  const material=parents.get(id);if(material)ordered.push({parent:tx,material});
 }
 for(const id of parents.keys())add(id);
 const needed:typeof ordered=[],unfunded=new Set<string>();
 for(const item of ordered){
  const tx=item.parent;
  if(!retained.has(tx.id)&&await status(tx.id))continue;
  const prevouts:Record<string,string>={};
  for(let i=0;i<tx.inputsLength;i++){
   const id=hex(tx.getInput(i).txid!);
   if(retained.has(tx.id)&&unfunded.has(id))throw new Error("Restore the earlier unilateral exit fees before continuing.");
   prevouts[id]=known.get(id)?.hex??hex(await o.provider.getRawTransaction(id));
  }
  if(!retained.has(tx.id))unfunded.add(tx.id);
  await verifyBitcoinRoot(tx.hex,prevouts,o.feeWallet.address);
  needed.push(item);
 }
 return {needed,standaloneRoots,fixedFees,construction,remember};
}
export async function executeSavedExit(o:Options){return executeVerifiedExit(o,await verifyExitGraph(o.material));}
export async function executeVerifiedExit(o:Options,pkg:import("@arkade-os/sdk").ExitPackage){
 const {account,key,replicas,material,provider,abort}=o;
 if(pkg.sweepAddress!==o.feeWallet.address||pkg.mode!=="graph"||pkg.network!==CHAIN.sdk||!Number.isSafeInteger(o.maxFee)||o.maxFee<0||!Number.isFinite(o.feeRate)||o.feeRate<1)
  throw new Error("Bitcoin recovery needs its exact wallet destination, fee rate and explicit fee limit.");
 const lightning=o.lightning&&o.records?await lightningExitPolicy(material,o.records,o.lightning.identity):undefined;
 if(pkg.vtxos.some(input=>input.path===`${lightningExitType}:unilateral`)&&!lightning)
  throw new Error("Lightning Bitcoin recovery needs its exact saved swap terms.");
 const checkpointHead=async(head:RecoveryHead)=>{
  await replicas.checkpoint(head.event,head.parts);
  await saveRecovery(account,{entity:head.record.entity,event:head.event,parts:head.parts,digest:recoveryDigest(head.record.payload),pending:0});
 };
 if(lightning){
  const source=materialRecord(o.records,material),terms=o.records?.get(lightning.entity);
  if(!source||!terms)throw new Error("Lightning Bitcoin recovery is missing its saved package or terms.");
  await Promise.all([source,terms].map(async head=>{
   const local=await recoveryRecord(account,head.record.entity);
   if(replicas!==o.activeReader?.()||local?.event.id!==head.event.id||local.pending)await checkpointHead(head);
  }));
 }
 if(o.boardingInput||material.source==="boarding"){
  const head=o.records?.get(`exit:${material.outpoint}`);
  if(!head||!sameRecoveryValue(head.record.payload,material))throw new Error("Original boarding recovery needs its exact saved sweep.");
  await checkpointHead(head);
 }
 const approved=new Map<string,BitcoinBroadcast>();
 // Count retained children too: a lost reply/reload cannot reset the package's
 // fee cap just because an earlier parent has since confirmed.
 const retained=packageFees(await feeRecords(account,key,pkg.sweepAddress),material);
 if(retained.reduce((sum,value)=>sum+value.fee,0)>o.maxFee)throw new Error("Saved Bitcoin recovery fee children exceed this fee budget.");
 // A resumed, confirmed ordinary sweep needs no ancestor replay or fee bump.
 const savedSweep=pkg.steps.find(step=>step.kind==="sweep");
 if(material.kind==="exit" && !lightning && savedSweep){
  let confirmed=false;
  try{confirmed=(await provider.getTxStatus(savedSweep.txid)).confirmed;}
  catch(error){if((error as {status?:number}).status!==404)throw error;}
  if(confirmed){
   abort.signal.throwIfAborted();
   await o.authority();
   return {preserved:false,fees:retained.reduce((sum,value)=>sum+value.fee,0)};
  }
 }
 const manualFees=retained.filter(value=>value.sponsorship&&o.sponsorships?.includes(raw(value.child).id));
 if(new Set(o.sponsorships).size!==(o.sponsorships?.length??0)||manualFees.length!==(o.sponsorships?.length??0))throw new Error("Fee sponsorship approval differs from the exact saved children.");
 // Saved sweeps have fixed signatures/fees. Check them against the current
 // estimate; never silently rebuild a saved operation to replace their bytes.
 for(const step of pkg.steps)if(step.kind==="sweep"){
  const sweep=raw(step.hex),fee=material.value-Number(sweep.getOutput(0).amount);
  try{
    const witness=sweep.getInput(0).finalScriptWitness!,leaf=CSVMultisigTapscript.decode(witness[witness.length-2]);
    if(leaf.params.pubkeys.length!==1)throw new Error("not ordinary");
   }catch{if(!lightning)throw new Error("Bitcoin conditional recovery needs its exact saved Lightning terms and owned signing descriptor.");}
  if(fee<Math.ceil(o.feeRate*sweep.vsize))throw new Error("Saved Bitcoin sweep fee is below the current estimate. Retain this package; a separately approved fee replacement is required.");
 }
 const check=async(transactions?:readonly Transaction[])=>{abort.signal.throwIfAborted();await o.authority(transactions);abort.signal.throwIfAborted();};
 await check();
 const rootSteps:Extract<import("@arkade-os/sdk").ExitStep,{kind:"broadcast"}>[]=[];
 const approvedRoots=new Map<string,string>(),rootBackups=new Set<RecoveryHead>();
 if(manualFees.length){
  const saved=materialRecord(o.records,material);
  if(!saved)throw new Error("Fee sponsorship needs its authenticated saved exit package.");
  rootBackups.add(saved);
 }
 for(const id of Object.keys(material.roots)){
  try{await provider.getTxStatus(id);continue;}catch(error){if((error as {status?:number}).status!==404)throw error;}
  const {signed,fee,backups}=await signedRoot(o,id);
  for(const saved of backups)rootBackups.add(saved);
  if(fee<BigInt(Math.ceil(o.feeRate*signed.vsize))&&!manualFees.some(value=>raw(value.parent).id===id))throw new Error("Saved Bitcoin root fee is below the current estimate. Retain its bytes; prepare and approve fee sponsorship if it has a P2A anchor.");
  approvedRoots.set(id,signed.hex);rootSteps.push({kind:"broadcast",txid:id,hex:signed.hex});
 }
 // SDK finalization assembles retained signatures without signing. Reuse each
 // original package/source event once, not another recovery record. Both
 // replicas must return the complete source and graph before publication.
 // Public Bitcoin prevouts are reconstructible and need no custom backup.
 const backups=[...rootBackups];
 for(let i=0;i<backups.length;i+=4)await Promise.all(backups.slice(i,i+4).map(saved=>replicas.checkpoint(saved.event,saved.parts)));
 if(rootSteps.length)await check();
 // Check known targets before waiting for CSV as well as at dispatch. An
 // already-spent output must not look like an immature output being checked.
 const spendIssue=await sweepSpendIssue(material,provider);
 if(spendIssue)throw Object.assign(new Error(spendIssue.message),{spendIssue});
 if(lightning?.kind==="claim"){
  const sweep=pkg.steps.find(step=>step.kind==="sweep")!;
  try{await provider.getTxStatus(sweep.txid);}catch(error){
   if((error as {status?:number}).status!==404)throw error;
   lightning.beforeBroadcast((await provider.getChainTip()).time*1000); // Avoid new ancestor fees for an already unsafe claim.
  }
 }
 const unspent=(tx:Transaction,parent?:Transaction)=>checkBitcoinInputs(provider,tx,parent);
 let feeFailure:unknown;
 const feeWallet:ExitFeeWallet={async bumpAnchor(parent){
  try {
   const value=await feeChild(o,parent);
   approved.set(raw(parent).id,value);
   return [parent,value.child];
  } catch(error) {
   feeFailure=error;
   throw error;
  }
 }};
 let lastTip: Awaited<ReturnType<OnchainProvider["getChainTip"]>> | undefined;
 let waiting: ExecutorEvent | undefined;
 function reportWait(event: ExecutorEvent) {
  const remainingMinutes = event.maturesAtTime !== undefined && lastTip
   ? Math.max(0, Math.ceil((event.maturesAtTime - lastTip.time) / 60)) : undefined;
  const remainingBlocks = event.maturesAtHeight !== undefined && lastTip
   ? Math.max(0, event.maturesAtHeight - lastTip.height) : undefined;
  o.progress({...event, remainingMinutes, remainingBlocks});
 }
 const observations=new Map<string,boolean>();
 const guarded=new Proxy(provider,{get(target,name){
  if(name==="getChainTip")return async()=>{
   const tip=await provider.getChainTip();
   const changed=tip.height!==lastTip?.height || tip.time!==lastTip?.time;
   lastTip=tip;
   if(waiting && changed)reportWait(waiting);
   return tip;
  };
  if(name==="getTxStatus")return async(id:string)=>{
   try{
    const status=await provider.getTxStatus(id);
    if((!status.confirmed && !observations.has(id)) || (status.confirmed && observations.get(id)===false)){
     observations.set(id,status.confirmed);
     o.progress({stepIndex:-1,kind:"broadcast",status:status.confirmed?"confirmed":"broadcast",txid:id});
    }
    return status;
   }catch(error){if((error as {status?:number}).status!==404)abort.abort(error);throw error;}
  };
  if(name==="broadcastTransaction")return async(...transactions:string[])=>{
   await check();
   const first=raw(transactions[0]),sweep=pkg.steps.find(step=>step.kind==="sweep"&&step.txid===first.id);
   let bitcoinTime:number|undefined;
   if(sweep?.kind==="sweep"){
    if(transactions.length!==1||transactions[0]!==sweep.hex)throw new Error("Bitcoin sweep bytes differ.");
    const tip=await provider.getChainTip();
    bitcoinTime=tip.time*1000;
    for(const input of exitInputs(material)){
     const status=await provider.getTxStatus(input.outpoint.split(":")[0]);
     const mature=status.confirmed&&(sweep.delay.type==="seconds"?status.blockTime!==undefined&&tip.time>=status.blockTime+sweep.delay.value:status.blockHeight!==undefined&&tip.height>=status.blockHeight+sweep.delay.value);
     if(!mature){
      o.progress({stepIndex:rootSteps.length+pkg.steps.indexOf(sweep),kind:"sweep",status:"waiting_csv",txid:sweep.txid,forVtxos:exitInputs(material).map(value=>value.outpoint)});
      // The SDK's existing non-final retry handles other fragments' CSV too.
      throw new Error("non-final: Bitcoin recovery sweep has not reached CSV maturity.");
     }
    }
   }else if(transactions.length===1&&approvedRoots.has(first.id)){
    if(transactions.length!==1||transactions[0]!==approvedRoots.get(first.id))throw new Error("Bitcoin root bytes differ.");
   }else{
    const value=approved.get(first.id);
    if(!value||transactions.length!==2||value.parent!==transactions[0]||value.child!==transactions[1])throw new Error("Bitcoin recovery package is not checkpointed.");
   }
   await unspent(first);if(transactions[1])await unspent(raw(transactions[1]),first);
   if(transactions[1]&&approved.get(first.id)?.sponsorship)await checkSponsorshipInputs(provider,first,raw(transactions[1]));
   if(sweep?.kind==="sweep"&&lightning?.kind==="claim")bitcoinTime=(await provider.getChainTip()).time*1000;
   await check(transactions.map(raw));
   await checkRetainedBitcoinInputs(account,key,pkg.sweepAddress,transactions.map(raw));
   abort.signal.throwIfAborted();
   // All awaited maturity, fee, spend-status and authority checks precede the
   // first public disclosure. Saved bytes/replica ACKs never prove disclosure.
   if(sweep?.kind==="sweep")lightning?.beforeBroadcast(bitcoinTime);
   const result=await provider.broadcastTransaction(...transactions);
   for(const encoded of transactions)o.progress({stepIndex:-1,kind:sweep?"sweep":"bump",status:"broadcast",txid:raw(encoded).id});
   return result;
  };
  const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
 }});
 // The SDK skips CPFP for parents already in its status view. Sponsor those
 // explicitly through the same fee journal/guard before continuing its iterator.
 // Missing ancestors still use its ordinary topological bump steps.
 for(const value of manualFees){
  const id=raw(value.parent).id;
  const progress=(status:"broadcast"|"confirmed")=>o.progress({kind:"bump",stepIndex:-1,status,txid:id,forVtxos:exitInputs(material).map(input=>input.outpoint)});
  if(!material.roots[id]&&!pkg.steps.some(step=>step.kind==="bump"&&step.parentHex===value.parent))throw new Error("Fee sponsorship parent differs from the selected saved graph.");
  let exists=false;try{await provider.getTxStatus(id);exists=true;}catch(error){if((error as {status?:number}).status!==404)throw error;}
  if(!exists&&!material.roots[id])continue;
  try{const status=await provider.getTxStatus(raw(value.child).id);progress(status.confirmed?"confirmed":"broadcast");continue;}catch(error){if((error as {status?:number}).status!==404)throw error;}
  const status=exists?await provider.getTxStatus(id):undefined;if(status?.confirmed)continue;
  const pair=await feeWallet.bumpAnchor(value.parent,o.feeRate);await guarded.broadcastTransaction(...pair);progress("broadcast");
 }
 // Only this explicit executor reads Bitcoin. No observer is attached that
 // could make routine Ark reconciliation depend on a Bitcoin/coordinator read.
 const executor=new UnilateralExit.Executor({...pkg,steps:[...rootSteps,...pkg.steps],feeRate:o.feeRate},guarded,{feeWallet,signal:abort.signal,pollIntervalMs:2000});
 for await(const event of executor){
  waiting=event.status==="waiting_csv" ? event : undefined;
  if(waiting)reportWait(waiting);
  else o.progress(event);
  if(event.status==="failed")throw feeFailure ?? new Error(event.reason??"Bitcoin recovery paused.");
 }
 await check();
 // Escrow packages end at the unchanged contract, never at a seller refund.
 if(material.kind==="exit"){
  const sweep=pkg.steps.find(step=>step.kind==="sweep");
  if(!sweep || !(await provider.getTxStatus(sweep.txid)).confirmed)
   throw new Error("The saved Bitcoin payment has not confirmed. Check again to resume.");
 }else for(const input of exitInputs(material)){
  const [id,index]=input.outpoint.split(":");
  if(!(await provider.getTxStatus(id)).confirmed)throw new Error("Bitcoin recovery output has not confirmed.");
  const spend=(await provider.getTxOutspends(id))[Number(index)];
  if(!spend)throw new Error("Bitcoin output spend status is unavailable. Check again to resume.");
  if(spend.spent)throw new Error("Bitcoin recovery output is already spent by a different transaction.");
 }
 return {preserved:material.kind==="escrow",fees:packageFees(await feeRecords(account,key,pkg.sweepAddress),material).reduce((sum,value)=>sum+value.fee,0)};
}

type RecoveryView = NonNullable<import("./types").WalletState["bitcoinRecovery"]>;
type RecoveryOutput = RecoveryView["packages"][number];

export function bitcoinRecoveryReview(
  packages: RecoveryOutput[], feeAddress: string, feeRate: number, feeBalance: RecoveryView["feeBalance"], stage: string,
): RecoveryView {
  return { packages, feeAddress, feeRate, feeBalance, phase: "review", stage };
}

export function savedBitcoinOutput(material: ExitMaterial, kind: string, sponsorships: SavedFeeSponsorship[] = []): RecoveryOutput {
  const {steps,sweepAddress} = readExitPackage(material);
  const sweep = steps.find(step => step.kind === "sweep");
  const sweepFee = sweep ? material.value - Number(raw(sweep.hex).getOutput(0).amount) : 0;
  const savedFees = sponsorships.filter(value => value.outpoint === material.outpoint);
  const packageID = savedFees.length ? packageIDFor(material) : undefined;
  return {
    outpoint: material.outpoint, kind, value: material.value, sweepFee, sweepAddress, sweepTxid:sweep?.txid,
    feeParents: feeSponsorshipParents(material, steps),
    sponsorships: savedFees.filter(value => value.packageID === packageID),
  };
}

export async function bitcoinRecoveryPackages(
  exitPackages: ExitMaterial[],
  records: Map<string, { record: RecoveryRecord }>,
  identity: MnemonicIdentity,
  sponsorships: SavedFeeSponsorship[],
  boardingInputs: Map<string, import("./boarding-recovery").BoardingInput>,
  operations: Iterable<FinancialOperation> = [],
) {
  const choices = new Map<string, { material?: ExitMaterial; kind?: string; parts?: ExitMaterial[]; blocked?: string }>();
  const groups = new Map<string, {parts: ExitMaterial[]; expectedAmount: number}>();
  const covered = new Set<string>(), seen = new Set<string>();
  for (const material of exitPackages)
    for (const input of material.inputs ?? []) {
      if (covered.has(input.outpoint))
        throw new Error("Bitcoin recovery contains competing combined claims. Keep both records for reconciliation.");
      covered.add(input.outpoint);
    }
  for (const material of exitPackages) {
    if (!material.inputs && (covered.has(material.outpoint) || seen.has(material.outpoint))) continue;
    seen.add(material.outpoint);
    const policy = await lightningExitPolicy(material, records, identity);
    if (!material.inputs && policy?.kind === "claim" && material.value < policy.expectedAmount!) {
      const group = groups.get(policy.entity) ?? {parts: [], expectedAmount: policy.expectedAmount!};
      group.parts.push(material);
      groups.set(policy.entity, group);
    } else choices.set(material.outpoint, { material, kind: policy ? `lightning-${policy.kind}` : material.kind });
  }
  for (const [entity, {parts, expectedAmount}] of groups) {
    parts.sort((a, b) => a.outpoint.localeCompare(b.outpoint));
    const total = parts.reduce((sum, value) => sum + value.value, 0);
    choices.set(parts[0].outpoint, {
      parts,
      blocked: records.has(`exit-combined:${entity.slice(4)}`)
        ? "Retain later fragments; resume the exact saved combined claim first."
        : parts.length < 2 || total < expectedAmount
          ? "More saved fragments are required to cover this invoice before disclosing its secret."
          : undefined,
    });
  }
  const packages: RecoveryOutput[] = [...choices].map(([outpoint, choice]) => {
    const material = choice.material;
    if (!material) {
      return {
        outpoint,
        kind: "lightning-fragments",
        value: choice.parts!.reduce((sum, value) => sum + value.value, 0),
        blocked: choice.blocked,
        needsPreparation: true,
      };
    }
    return savedBitcoinOutput(material, choice.kind!, sponsorships);
  });
  for (const [outpoint, input] of boardingInputs) {
    const existing = packages.find((value) => value.outpoint === outpoint);
    if (existing) existing.blocked = input.blocked;
    else packages.push({ outpoint, kind: "boarding", value: input.value, blocked: input.blocked, needsPreparation: true });
  }
  const conflict = retainedBitcoinInputs(records, operations);
  const selections = new Map(packages.map(output => {
    const choice = choices.get(output.outpoint);
    const original = boardingInputs.get(output.outpoint);
    const inputs = choice?.material ? exitInputs(choice.material) : choice?.parts;
    const targets = new Set(inputs?.map(input => input.outpoint) ?? [output.outpoint]);
    if (original) targets.add(output.outpoint);
    const kind = choice?.material?.kind;
    output.blocked ??= conflict(targets, kind);
    return [output.outpoint, {
      ...choice, original, targets,
      checkRecords(currentOperations: Iterable<FinancialOperation>) {
        const reason = retainedBitcoinInputs(records, currentOperations)(targets, kind);
        if (reason) throw new Error(reason);
      },
    }];
  }));
  return { selections, packages };
}

function retainedBitcoinInputs(
  records: ReadonlyMap<string, { record: RecoveryRecord }>,
  operations: Iterable<FinancialOperation>,
) {
  const all = new Map<string, string>(), escrow = new Map<string, string>();
  function reserve(point: string, reason: string, includesEscrow = true) {
    all.set(point, reason);
    if (includesEscrow) escrow.set(point, reason);
  }
  function reserveBatch(request: BatchRequest) {
    const proof = financialPSBT(request.intent!.proof);
    for (let i = 1; i < proof.inputsLength; i++) {
      const input = proof.getInput(i);
      reserve(`${hex(input.txid!)}:${input.index}`, "A saved boarding or renewal operation uses this input. Check the original operation before retrying recovery.");
    }
  }
  for (const [entity, { record }] of records) {
    const value = record.payload;
    for (const point of retainedEscrowInputs(record.entity, value))
      reserve(`${point.txid}:${point.vout}`, "This input is reserved for an exact escrow registration. Reconcile the original batch first.");
    if (value.stage === "boarding" && !records.has(entity.replace(/:boarding$/, ":boarding-aborted")))
      reserveBatch(value.request as BatchRequest);
    if (value.stage === "submit") {
      const includesEscrow = records.has(entity.replace(/:submit$/, ":finalize")) || records.has(entity.replace(/:submit$/, ":observed"));
      for (const point of selectedInputs(value.request as import("./psbt").Submit))
        reserve(`${point.txid}:${point.vout}`, `Saved Ark operation ${entity.replace(/:submit$/, "")} uses this input. Check that operation’s outcome before retrying recovery.`, includesEscrow);
    }
  }
  for (const operation of operations) {
    const batch = operation.stages.get("boarding");
    if (batch?.stage === "boarding" && !operation.stages.has("boarding-aborted")) reserveBatch(batch.request);
  }
  return (targets: Iterable<string>, kind?: ExitMaterial["kind"]) => {
    const reservations = kind === "escrow" ? escrow : all;
    for (const point of targets) {
      const reason = reservations.get(point);
      if (reason) return reason;
    }
  };
}
