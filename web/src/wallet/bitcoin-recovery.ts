import {retainedEscrowInputs} from "./boarding";
import {verifyRuling} from "./dispute";
import {EsploraProvider,OnchainWallet,Transaction,TxWeightEstimator,UnilateralExit,P2A,CSVMultisigTapscript,type MnemonicIdentity,type OnchainProvider,type ExitFeeWallet,type ExecutorEvent,type IntentRepository} from "@arkade-os/sdk";
import {hex,unhex,fromBase64} from "../protocol";
import {CHAIN} from "../deployment";
import {readExitPackage,verifyExitGraph,verifyBitcoinRoot,exitInputs,type ExitMaterial} from "./exit";
import type {BatchRequest} from "./boarding";
import {saveRecovery,queueRecovery,recoveryRecord,recoveryDigest,acknowledgeRecovery,localRecovery,sameRecoveryValue} from "./recovery-store";
import {decodeRecovery,type RecoveryRecord,type RecoveryHead} from "./recovery";
import type {RecoveryReplicas} from "./recovery";
import {lightningExitPolicy} from "./lightning";
import {bitcoinDisputeVerification,bitcoinDisputeTemplate,bitcoinDisputeFeeBytes,verifyBitcoinDispute,verifyBitcoinAuthorization,type BitcoinDisputePackage} from "./bitcoin-dispute";
import {details,binding,participant,payoutExecutor,checkpointTrade,rulingDigest,rulingConsent,rulingUsesBitcoin,payouts} from "../trade/model";
import {tradeIdentity,escrowKey,signTrade,type WalletKeys} from "./keys";
import {SingleKey} from "@arkade-os/sdk";
import {psbtString, financialPSBT, selectedInputs} from "./psbt";
import type {tradeCommands} from "./trade-runtime";
import type {EscrowExitMaterial} from "./escrow-exit";
import type {Trade} from "../protocol";
import {localFinancialReservations, recipientAuthorizationOnly, type FinancialOperation} from "./financial";
import {reservedInputs} from "./input-exclusions";

const raw=(value:string)=>Transaction.fromRaw(unhex(value));
async function disputeInputReservations(o:{keys:WalletKeys;trade:Trade;intents:Pick<IntentRepository,"getLockedVtxoOutpoints">;current:()=>void}){
 const operations=await localFinancialReservations(o.keys.accountID,o.keys.recovery);o.current();
 const d=details(o.trade);
 // The ordinary release's recipient-only shares cannot submit or finalize.
 // Recognize only that same trade/generation and the exact three escrow inputs;
 // retain its signatures/exclusion everywhere else, including ordinary sends.
 const exception=(values:FinancialOperation[])=>{
 const approvals=values.filter(operation=>{
  if(!recipientAuthorizationOnly(operation))return false;
  const saved=operation.stages.get("submit");if(saved?.stage!=="submit"||saved.protocol!=="arket.market.v1")return false;
  const approval=saved.payment!.trade!,old=details(approval.snapshot),inputs=selectedInputs(saved.request);
  return approval.member.id===o.trade.id&&approval.snapshot.id===o.trade.id&&approval.member.generation===d.generation&&old.generation===d.generation&&
   approval.member.actor===participant(o.trade,"buyer").actor&&old.outcome===undefined&&sameRecoveryValue(old.locks,d.locks)&&
   inputs.length===d.locks.length&&inputs.every(input=>d.locks.some(lock=>input.txid===lock.txid&&input.vout===lock.vout&&input.script===lock.script&&input.value===BigInt(lock.value)));
 });
 return approvals.length===1?approvals[0].id:undefined;
 };
 const except=exception(operations);
 const locked=await o.intents.getLockedVtxoOutpoints(except);o.current();
 // Native reads may overlap a newly retained finalize or another operation.
 const latest=await localFinancialReservations(o.keys.accountID,o.keys.recovery);o.current();
 return [...locked,...reservedInputs(latest,exception(latest)===except?except:undefined)];
}
const entityFor=(packageID:string,parent:string)=>`bitcoin:${recoveryDigest({packageID,parent})}`;
type BitcoinBroadcast={kind:"bitcoin-broadcast";outpoint:string;packageID:string;parent:string;child:string;fee:number;feeRate:number;destination:string;sponsorship?:true;
 budget?:{id:string;limit:number}};
export type FeeSponsorship={parent:string;child:string;fee:number;feeRate:number;inputs:string[];destination:string};
const packageIDFor=(material:ExitMaterial)=>recoveryDigest({package:material.package,roots:material.roots});
const hasAnchor=(tx:Transaction)=>Array.from({length:tx.outputsLength},(_,i)=>tx.getOutput(i)).some(output=>hex(output.script!)===hex(P2A.script));
function feeSponsorshipParents(material: ExitMaterial, steps: ReturnType<typeof readExitPackage>["steps"]) {
 return [...new Set([...Object.values(material.roots),...steps.flatMap(step=>step.kind==="bump"?[step.parentHex]:[])]
  .map(raw).filter(hasAnchor).map(tx=>tx.id))];
}
function validateBitcoinBroadcast(value:BitcoinBroadcast){
 const parent=raw(value.parent),child=raw(value.child),inputs=Array.from({length:child.inputsLength},(_,i)=>child.getInput(i));
 if(value.kind!=="bitcoin-broadcast"||value.sponsorship!==undefined&&value.sponsorship!==true||!/^([a-f0-9]{64}):[0-9]+$/.test(value.outpoint)||!/^[a-f0-9]{64}$/.test(value.packageID)||
  !Number.isSafeInteger(value.fee)||value.fee<1||!Number.isFinite(value.feeRate)||value.feeRate<1||child.inputsLength<2||child.inputsLength>100||child.outputsLength!==1||
  new Set(inputs.map(input=>`${input.txid&&hex(input.txid)}:${input.index}`)).size!==inputs.length||
  !inputs[0].txid||hex(inputs[0].txid)!==parent.id||inputs[0].index===undefined||hex(parent.getOutput(inputs[0].index!).script!)!==hex(P2A.script)||!value.destination||
  value.budget&&(!/^[a-f0-9]{64}$/.test(value.budget.id)||!Number.isSafeInteger(value.budget.limit)||value.budget.limit<1))
  throw new Error("Bitcoin recovery fee journal is invalid.");
 return {parent,child};
}
export function validateBitcoinRecords(records:Map<string,{record:RecoveryRecord}>,destination:string){
 for(const [entity,{record}]of records)if(entity.startsWith("bitcoin:")){
  const value=record.payload as BitcoinBroadcast,{parent}=validateBitcoinBroadcast(value);
  if(record.revision!==1||record.parent!==null||entity!==entityFor(value.packageID,parent.id)||value.destination!==destination)throw new Error("Bitcoin recovery journal binding differs.");
 }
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
  if(name==="getTxStatus"||name==="getTxOutspends")return async(txid:string)=>{
   try{
    if(name==="getTxOutspends")return await(await request(`/tx/${txid}/outspends`,true)).json();
    const status=await (await request(`/tx/${txid}/status`,true)).json();
    if(status.confirmed!==true){if(status.confirmed!==false)throw new Error("Invalid Bitcoin confirmation status.");return {confirmed:false};}
    if(!Number.isSafeInteger(status.block_height)||status.block_height<1||!/^([a-f0-9]{64})$/.test(status.block_hash))throw new Error("Bitcoin confirmation is missing its exact block.");
    let origin=origins.get(status.block_hash);
    if(!origin){origin=(async()=>{
      const block=await(await request(`/block/${status.block_hash}`)).json();
      if(block.height!==status.block_height||!/^([a-f0-9]{64})$/.test(block.previousblockhash))throw new Error("Bitcoin block binding differs.");
      const previous=await(await request(`/block/${block.previousblockhash}`)).json();
      if(!Number.isSafeInteger(previous.mediantime)||previous.mediantime<=0||previous.height!==status.block_height-1)throw new Error("Bitcoin CSV origin MTP is unavailable.");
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
 provider:OnchainProvider;abort:AbortController;feeRate:number;maxFee:number;authority:(transactions?:readonly Transaction[])=>Promise<void>;progress:(event:ExecutorEvent)=>void;
 records?:Map<string,RecoveryHead>;
 boardingInput?:boolean;
 activeReader?:()=>RecoveryReplicas|undefined;
 sponsorships?:string[];
 // Optional explicit scope across several saved graphs; never inferred from
 // trade state or used as a production automatic funding allowance.
 feeBudget?:{id:string;limit:number};
 verifyFee?:(child:string,prevouts:Record<string,string>)=>Promise<void>;
 feeReview?:string[];
 lightning?:{identity:MnemonicIdentity}};

async function feeRecords(account:string,key:Uint8Array,destination:string){
 const values:BitcoinBroadcast[]=[];
 for(const saved of await localRecovery(account))if(saved.entity.startsWith("bitcoin:")||saved.entity.startsWith("bitcoin-outcome:")||saved.entity.startsWith("bitcoin-preparation:")){
  const record=decodeRecovery(key,saved.event,saved.parts),value=record.payload as BitcoinBroadcast;
  if(saved.entity.startsWith("bitcoin-preparation:")){
   if(record.payload.kind==="bitcoin-dispute-review"||record.payload.kind==="bitcoin-dispute-signature")continue;
   const plan=record.payload.preparation as BitcoinDisputePreparation;
   if(record.payload.kind!=="bitcoin-dispute-preparation"||!plan||saved.entity!==`bitcoin-preparation:${plan.trade.id}`||plan.id!==preparationID(plan))throw new Error("Bitcoin fee preparation bindings are incomplete.");
   values.push({kind:"bitcoin-broadcast",outpoint:plan.materials[0].outpoint,packageID:plan.id,parent:financialPSBT(plan.parent).hex,child:plan.child,fee:plan.feeSats,feeRate:plan.feeRate,destination:plan.feeAddress});
   continue;
  }
  if(saved.entity.startsWith("bitcoin-outcome:")){
   if(record.payload.kind!=="bitcoin-dispute-delivery")continue;
   const pkg=record.payload.package as BitcoinDisputePackage,packageID=pkg&&recoveryDigest(pkg);
   if(!pkg||pkg.format!=="arket.bitcoin-dispute.v1"||record.revision!==1||record.parent!==null||saved.entity!==`bitcoin-outcome:${pkg.trade}:${packageID}`||!pkg.materials?.[0])
    throw new Error("Bitcoin dispute fee reservations are incomplete. Keep the original package.");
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

type BitcoinDisputePreparation={id:string;trade:Trade;parent:string;child:string;feeSats:number;feeRate:number;feeAddress:string;
 feeRoots:Record<string,string>;materials:EscrowExitMaterial[];peer?:string;ancestors?:{feeSats:number;children:string[];budget:{id:string;limit:number}}};
export type BitcoinDisputeReview={id:string;feeSats:number;ancestorFeeSats:number;totalFeeSats:number;feeRate:number;feeAddress:string;awards:{owner:string;sats:number}[]};
const preparationID=(p:BitcoinDisputePreparation)=>recoveryDigest({trade:p.trade.id,generation:details(p.trade).generation,ruling:rulingDigest(details(p.trade).ruling!),parent:p.parent,child:p.child,feeSats:p.feeSats,feeRate:p.feeRate,feeAddress:p.feeAddress,materials:p.materials,feeRoots:p.feeRoots});
const preparationReview=(p:BitcoinDisputePreparation):BitcoinDisputeReview=>{
 const awards=payouts(p.trade);
 return {id:recoveryDigest({id:p.id,ancestors:p.ancestors}),feeSats:p.feeSats,ancestorFeeSats:p.ancestors!.feeSats,totalFeeSats:p.feeSats+p.ancestors!.feeSats,feeRate:p.feeRate,feeAddress:p.feeAddress,
  awards:(["buyer","seller","arbiter"] as const).map(owner=>({owner,sats:Number(awards.find(out=>(out.owner??"arbiter")===owner)?.amount??0n)}))};
};
async function retainedPreparation(keys:WalletKeys,trade:Trade){
 const saved=await recoveryRecord(keys.accountID,`bitcoin-preparation:${trade.id}`);
 if(!saved)return;
 const record=decodeRecovery(keys.recovery,saved.event,saved.parts),p=record.payload.preparation as BitcoinDisputePreparation;
 if(record.payload.kind!=="bitcoin-dispute-preparation"||!p||p.id!==preparationID(p)||p.trade.id!==trade.id||
  hex(financialPSBT(p.parent).unsignedTx)!==hex(bitcoinDisputeTemplate({...trade,details:JSON.stringify({...details(trade),rulingConsents:details(p.trade).rulingConsents})}).unsignedTx)||rulingDigest(details(p.trade).ruling!)!==rulingDigest(details(trade).ruling!))
  throw new Error("Bitcoin dispute preparation differs from the current ruling. Keep the exact saved records.");
 let latest=saved;
 for(const [phase,kind]of [["review","bitcoin-dispute-review"],["signed","bitcoin-dispute-signature"]] as const){
  const savedPhase=await recoveryRecord(keys.accountID,`${saved.entity}:${phase}`);if(!savedPhase)continue;
  const step=decodeRecovery(keys.recovery,savedPhase.event,savedPhase.parts);
  if(step.revision!==1||step.parent!==null||step.payload.kind!==kind||step.payload.preparation!==p.id)throw new Error("Bitcoin preparation phase differs from its exact plan.");
  if(phase==="review")p.ancestors=step.payload.ancestors as NonNullable<BitcoinDisputePreparation["ancestors"]>;
  else p.peer=step.payload.peer as string;
  latest=savedPhase;
 }
 return {saved:latest,p};
}
function bitcoinConsent(keys:WalletKeys,trade:Trade):Trade{
 const actor=tradeIdentity(keys,trade.id).actor;
 verifyRuling(trade);
 if(!rulingConsent(trade,actor)||!rulingUsesBitcoin(trade))throw new Error("The exact trader selection must be accepted before Bitcoin preparation.");
 return trade;
}

// Construction uses the public SDK bumper/selector. Placeholder witnesses only
// supply its exact size estimate; they are never retained as executable bytes.
export async function prepareBitcoinDispute(o:{keys:WalletKeys;trade:Trade;materials:EscrowExitMaterial[];feeWallet:OnchainWallet;provider:OnchainProvider;
 intents:Pick<IntentRepository,"getLockedVtxoOutpoints">;current:()=>void;replicas:RecoveryReplicas;records:Map<string,RecoveryHead>;abort:AbortController}):Promise<BitcoinDisputeReview>{
 const finish=async(p:BitcoinDisputePreparation)=>{
  if(!p.ancestors){
   const saved=(await recoveryRecord(o.keys.accountID,`bitcoin-preparation:${o.trade.id}`))!;
   await o.replicas.checkpoint(saved.event,saved.parts);o.current();await acknowledgeRecovery(o.keys.accountID,saved.entity,saved.event.id);o.current();
   const quote=await previewExitFees({account:o.keys.accountID,key:o.keys.recovery,feeWallet:o.feeWallet,provider:o.provider,replicas:o.replicas,records:o.records,abort:o.abort,
    feeRate:p.feeRate,maxFee:100000,feeBudget:{id:p.id,limit:100000},authority:async()=>o.current(),progress:()=>{}},p.materials.map(material=>({material})));
   o.current();p={...p,ancestors:{feeSats:quote.totalFee,children:quote.packages.map(item=>raw(item.child).id),budget:quote.budget}};
   await queueRecovery(o.keys.accountID,o.keys.recovery,`${saved.entity}:review`,{kind:"bitcoin-dispute-review",preparation:p.id,ancestors:p.ancestors},false,o.current);o.current();
  }
  return preparationReview(p);
 };
 o.current();const retained=await retainedPreparation(o.keys,o.trade);o.current();if(retained)return finish(retained.p);
 if(details(o.trade).bitcoin)throw new Error("Restore the exact saved Bitcoin preparation before continuing this accepted payment.");
 if(tradeIdentity(o.keys,o.trade.id).actor!==participant(o.trade,payoutExecutor(o.trade)).actor)throw new Error("Only the designated trader can prepare this Bitcoin payment.");
 const trade=bitcoinConsent(o.keys,o.trade),parent=bitcoinDisputeTemplate(trade),materials=structuredClone(o.materials);
 if(materials.length!==3)throw new Error("Restore the three exact escrow exit packages first.");
 for(const [i,material]of materials.entries()){
  const lock=details(o.trade).locks[i];await verifyExitGraph(material);o.current();
  if(material.outpoint!==`${lock.txid}:${lock.vout}`||material.script!==lock.script||material.value!==lock.value||!sameRecoveryValue(material.escrow,binding(trade,lock.role)))throw new Error("Bitcoin preparation changes an original escrow.");
 }
 const parentPSBT=psbtString(parent);
 for(let i=0;i<parent.inputsLength;i++){const [control,script]=parent.getInput(i).tapLeafScript![0];parent.updateInput(i,{finalScriptWitness:[new Uint8Array(64),new Uint8Array(64),script.slice(0,-1),new Uint8Array([control.version,...control.internalKey,...control.merklePath.flatMap(value=>[...value])])]});}
 const feeRate=await o.provider.getFeeRate();o.current();if(typeof feeRate!=="number"||!Number.isFinite(feeRate)||feeRate<1||feeRate>1000)throw new Error("Bitcoin fee estimate is unavailable. Try again.");
 const retainedFees=await feeRecords(o.keys.accountID,o.keys.recovery,o.feeWallet.address),blocked=await o.intents.getLockedVtxoOutpoints();o.current();
 const reserved=new Set([...blocked.map(point=>`${point.txid}:${point.vout}`),...reservedInputs(await localFinancialReservations(o.keys.accountID,o.keys.recovery)).map(point=>`${point.txid}:${point.vout}`),
  ...retainedFees.flatMap(value=>{const child=raw(value.child);return Array.from({length:child.inputsLength-1},(_,i)=>{const input=child.getInput(i+1);return `${hex(input.txid!)}:${input.index}`;});})]);
 const eligible=Object.create(o.feeWallet) as OnchainWallet;eligible.getCoins=async()=>(await o.feeWallet.getCoins()).filter(coin=>coin.status.confirmed&&!reserved.has(`${coin.txid}:${coin.vout}`));
 const [,childHex]=await eligible.bumpAnchor(parent.hex,feeRate);o.current();
 const child=raw(childHex),feeRoots:Record<string,string>={};let inputValue=0n;
 for(let i=1;i<child.inputsLength;i++){
  const input=child.getInput(i),id=hex(input.txid!),source=raw(hex(await o.provider.getRawTransaction(id)));o.current();
  if(source.id!==id||!source.getOutput(input.index!)?.amount)throw new Error("Bitcoin fee prevouts differ.");
  feeRoots[id]=source.hex;inputValue+=source.getOutput(input.index!).amount!;
 }
 await verifyBitcoinRoot(childHex,{[parent.id]:parent.hex,...feeRoots},o.feeWallet.address);o.current();
 const p:BitcoinDisputePreparation={id:"",trade:checkpointTrade(trade),parent:parentPSBT,child:childHex,feeSats:Number(inputValue-child.getOutput(0).amount!),feeRate,feeAddress:o.feeWallet.address,feeRoots,materials};p.id=preparationID(p);
 await queueRecovery(o.keys.accountID,o.keys.recovery,`bitcoin-preparation:${o.trade.id}`,{kind:"bitcoin-dispute-preparation",preparation:p},false,o.current);o.current();return finish(p);
}

export async function approveBitcoinDispute(o:{keys:WalletKeys;trade:Trade;id:string;replicas:RecoveryReplicas;provider:OnchainProvider;intents:Pick<IntentRepository,"getLockedVtxoOutpoints">;current:()=>void;commands:ReturnType<typeof tradeCommands>}){
 const retained=await retainedPreparation(o.keys,o.trade);o.current();
 if(!retained||!retained.p.ancestors||preparationReview(retained.p).id!==o.id)throw new Error("Bitcoin fee review changed. Open the exact saved review before approval.");
 let {p,saved}=retained;
 const rate=await o.provider.getFeeRate();if(typeof rate!=="number"||!Number.isFinite(rate)||rate<1||rate>p.feeRate)throw new Error("Bitcoin fees changed or are unavailable. The saved payment was not replaced.");o.current();
 const checkpoint=async()=>{await o.replicas.checkpoint(saved.event,saved.parts);o.current();await acknowledgeRecovery(o.keys.accountID,saved.entity,saved.event.id);o.current();};
 await checkpoint();
 if(!p.peer){
  const key=escrowKey(o.keys,o.trade.id,details(o.trade).generation);
  try{const signed=await SingleKey.fromPrivateKey(key).sign(financialPSBT(p.parent));o.current();p={...p,peer:psbtString(signed)};}
  finally{key.fill(0);}
  saved=await queueRecovery(o.keys.accountID,o.keys.recovery,`bitcoin-preparation:${o.trade.id}:signed`,{kind:"bitcoin-dispute-signature",preparation:p.id,peer:p.peer},false,o.current);o.current();await checkpoint();
 }
 const inputs=new Set([financialPSBT(p.parent),raw(p.child)].flatMap(tx=>Array.from({length:tx.inputsLength},(_,i)=>{const input=tx.getInput(i);return `${hex(input.txid!)}:${input.index}`;})));
 const reserved=await disputeInputReservations(o);o.current();
 if(reserved.some(point=>inputs.has(`${point.txid}:${point.vout}`)))throw new Error("Bitcoin payment inputs are reserved by another saved operation.");
 await checkRetainedBitcoinInputs(o.keys.accountID,o.keys.recovery,p.feeAddress,[financialPSBT(p.parent),raw(p.child)]);o.current();
 const proposal={generation:details(p.trade).generation,ruling:rulingDigest(details(p.trade).ruling!),parent:p.peer!,child:p.child,feeSats:p.feeSats,feeRate:p.feeRate,feeAddress:p.feeAddress,feeRoots:p.feeRoots,ancestors:p.ancestors};
 const trade=details(o.trade).bitcoin?o.trade:await o.commands.post(o.trade,"bitcoin",{bitcoin:proposal});o.current();
 const authorization=verifyBitcoinAuthorization(trade);
 if(!authorization||authorization.child!==p.child||authorization.ruling!==proposal.ruling||authorization.feeSats!==p.feeSats||authorization.feeRate!==p.feeRate||authorization.feeAddress!==p.feeAddress||recoveryDigest(authorization.ancestors!)!==recoveryDigest(p.ancestors!)||hex(financialPSBT(authorization.parent).unsignedTx)!==hex(financialPSBT(p.parent).unsignedTx))throw new Error("Bitcoin signing reply differs from the exact approved payment.");
 const parent=financialPSBT(authorization.parent);parent.finalize();
 const value:BitcoinDisputePackage={format:"arket.bitcoin-dispute.v1",trade:trade.id,generation:proposal.generation,ruling:proposal.ruling,parent:parent.hex,child:p.child,feeSats:p.feeSats,feeRate:p.feeRate,feeAddress:p.feeAddress,materials:p.materials,feeRoots:p.feeRoots,feeConsent:{actor:tradeIdentity(o.keys,trade.id).actor,signature:""}};
 value.feeConsent.signature=signTrade(bitcoinDisputeFeeBytes(value),o.keys,trade.id);
 await verifyBitcoinDispute(trade,value);o.current();
 const record=await queueRecovery(o.keys.accountID,o.keys.recovery,`bitcoin-outcome:${trade.id}:${recoveryDigest(value)}`,{kind:"bitcoin-dispute-delivery",package:value},false,o.current);o.current();
 await o.replicas.checkpoint(record.event,record.parts);o.current();await acknowledgeRecovery(o.keys.accountID,record.entity,record.event.id);o.current();
 const context=await queueRecovery(o.keys.accountID,o.keys.recovery,`trade-context:${trade.id}`,{kind:"trade-context",trade:checkpointTrade(trade)},false,o.current);
 await o.replicas.checkpoint(context.event,context.parts);o.current();await acknowledgeRecovery(o.keys.accountID,context.entity,context.event.id);
 return {trade,value,id:recoveryDigest(value)};
}
async function checkRetainedBitcoinInputs(account:string,key:Uint8Array,destination:string,transactions:Transaction[]){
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
async function checkBitcoinInputs(provider:OnchainProvider,tx:Transaction,packageParent?:Transaction){
 for(let i=0;i<tx.inputsLength;i++){
  const input=tx.getInput(i),id=hex(input.txid!);if(packageParent?.id===id)continue;
  const spend=(await provider.getTxOutspends(id))[input.index!];
  if(!spend)throw new Error("Bitcoin input spend status is incomplete.");
  if(spend.spent&&spend.txid!==tx.id)throw new Error("Bitcoin recovery input is already spent by another transaction.");
 }
}
async function checkSponsorshipInputs(provider:OnchainProvider,parent:Transaction,child:Transaction){
 // SDK bumpAnchor always creates a v3 child. Bitcoin Core's TRUC policy
 // requires a v3 unconfirmed parent and confirmed remaining inputs:
 // https://github.com/bitcoin/bitcoin/blob/master/src/policy/truc_policy.h
 if(parent.version!==3||parent.vsize>10000||child.version!==3)throw new Error("The SDK's v3 fee child requires a saved v3 parent within relay limits; existing signatures cannot be replaced.");
 for(const [tx,start]of [[parent,0],[child,1]] as const)for(let i=start;i<tx.inputsLength;i++){
  if(!(await provider.getTxStatus(hex(tx.getInput(i).txid!))).confirmed)throw new Error("Fee sponsorship waits for the parent's ancestors and other fee inputs to confirm.");
 }
}

// The canonical recovery record owns the exact payout and fee consent. The
// isolated worker controls use this same SDK executor; production is disabled.
// Ancestors reuse the existing verified exit owner and reviewed fee children.
export async function executeBitcoinDispute(o:{keys:WalletKeys;trade:Trade;packageID:string;replicas:RecoveryReplicas;intents:Pick<IntentRepository,"getLockedVtxoOutpoints">;
 provider:OnchainProvider;abort:AbortController;current:()=>void;progress:(event:ExecutorEvent)=>void;
 ancestors?:{feeWallet:OnchainWallet;records:Map<string,RecoveryHead>}}){
 const check=()=>{o.abort.signal.throwIfAborted();o.current();};
 check();
 const trade=structuredClone(o.trade),entity=`bitcoin-outcome:${trade.id}:${o.packageID}`;
 const saved=await recoveryRecord(o.keys.accountID,entity);check();
 if(!saved)throw new Error("Restore the exact signed Bitcoin dispute package before execution.");
 const record=decodeRecovery(o.keys.recovery,saved.event,saved.parts),value=record.payload.package as BitcoinDisputePackage;
 if(record.entity!==entity||record.revision!==1||record.parent!==null||record.payload.kind!=="bitcoin-dispute-delivery"||recoveryDigest(value)!==o.packageID)
  throw new Error("Bitcoin dispute recovery binding differs.");
 const verified=await bitcoinDisputeVerification(trade,value),summary=verified.summary;check();
 if(tradeIdentity(o.keys,trade.id).actor!==participant(trade,payoutExecutor(trade)).actor)
  throw new Error("Only the designated trader can approve this Bitcoin dispute execution.");
 const parent=raw(value.parent),child=raw(value.child),locks=details(trade).locks;
 const roots=new Map(value.materials.flatMap(material=>[
  ...Object.entries(material.roots),...readExitPackage(material).steps.flatMap(step=>step.kind==="bump"?[[step.parentTxid,step.parentHex] as const]:[]),
 ]));
 // Reconcile the exact accepted payout before preserving ancestors. Their
 // consumption by this payout is progress, not a generic escrow exit conflict.
 const observed=await verified.observe(o.provider,check);check();
 if(observed.state==="conflict")throw new Error("Bitcoin dispute inputs are spent by a conflicting transaction.");
 if(observed.state==="confirmed")return {summary,observation:observed};
 const authority=async(transactions:readonly Transaction[])=>{
  const inputs=new Set(transactions.flatMap(tx=>Array.from({length:tx.inputsLength},(_,i)=>{const input=tx.getInput(i);return `${hex(input.txid!)}:${input.index}`;})));
  const blocked=await disputeInputReservations({...o,trade,current:check});check();
  if(blocked.some(point=>inputs.has(`${point.txid}:${point.vout}`)))throw new Error("Bitcoin dispute inputs are reserved by another saved SDK or Ark operation.");
 };
 await o.replicas.checkpoint(saved.event,saved.parts);check();
 await acknowledgeRecovery(o.keys.accountID,entity,saved.event.id);check();
 if(!observed.parentPresent&&o.ancestors){
  const retained=await retainedPreparation(o.keys,trade);check();const approved=retained?.p.ancestors,authorization=verifyBitcoinAuthorization(trade);
  if(!approved||retained.p.child!==value.child||!sameRecoveryValue(approved,authorization.ancestors)||authorization.child!==value.child||authorization.operation!==parent.id)throw new Error("Restore the exact ancestor fee review before unrolling.");
  for(const material of value.materials)await executeVerifiedExit({account:o.keys.accountID,key:o.keys.recovery,replicas:o.replicas,material,feeWallet:o.ancestors.feeWallet,provider:o.provider,abort:o.abort,
   feeRate:value.feeRate,maxFee:approved.feeSats,feeBudget:approved.budget,feeReview:approved.children,records:o.ancestors.records,authority:async transactions=>{
    check();const graph=readExitPackage(material);
    await authority(transactions??[...Object.values(material.roots),...graph.steps.flatMap(step=>step.kind==="bump"?[step.parentHex]:[])].map(raw));
   },progress:o.progress},readExitPackage(material));
  check();
 }else if(!observed.parentPresent&&value.materials.some(material=>readExitPackage(material).steps.length))throw new Error("Approve the exact ancestor unrolling fees first.");
 let additionalMaturityAnnounced=false;
 const provider=new Proxy(o.provider,{get(target,name){
  if(name==="broadcastTransaction")return async(...transactions:string[])=>{
   check();
   if(transactions.length===1&&transactions[0]===value.parent)transactions=[value.parent,value.child];
   // One decision pass may use several outputs of the same root. Discard all
   // observations after this dispatch; retries must read current chain state.
   const statuses=new Map<string,ReturnType<OnchainProvider["getTxStatus"]>>(),raws=new Map<string,ReturnType<OnchainProvider["getRawTransaction"]>>();
   const pass=new Proxy(target,{get(source,key){
    if(key==="getTxStatus")return (id:string)=>{let read=statuses.get(id);if(!read){read=source.getTxStatus(id);statuses.set(id,read);}return read;};
    if(key==="getRawTransaction")return (id:string)=>{let read=raws.get(id);if(!read){read=source.getRawTransaction(id);raws.set(id,read);}return read;};
    const member=Reflect.get(source,key,source);return typeof member==="function"?member.bind(source):member;
   }});
   if(!(transactions.length===2&&transactions[0]===value.parent&&transactions[1]===value.child||transactions.length===1&&transactions[0]===value.child))
    throw new Error("Bitcoin dispute execution must retain its exact parent and fee child.");
   const rate=await target.getFeeRate();check();
   if(typeof rate!=="number"||!Number.isFinite(rate)||rate<1||rate>value.feeRate)
    throw new Error("The saved Bitcoin dispute fee needs a fresh review; no replacement was submitted.");
   const tip=await target.getChainTip();check();
   if(!Number.isSafeInteger(tip.height)||tip.height<1||!Number.isSafeInteger(tip.time)||tip.time<1)
    throw new Error("Bitcoin dispute maturity authority is incomplete.");
   for(const lock of locks){
    const status=await pass.getTxStatus(lock.txid);check();
    if(!status.confirmed||!Number.isSafeInteger(status.blockHeight)||status.blockHeight!<1||
      !Number.isSafeInteger(status.blockTime)||status.blockTime!<1||tip.time<status.blockTime!+details(trade).delay){
     if(!additionalMaturityAnnounced){additionalMaturityAnnounced=true;o.progress({stepIndex:0,kind:"sweep",status:"waiting_csv",txid:parent.id,forVtxos:locks.map(lock=>`${lock.txid}:${lock.vout}`)});check();}
     throw new Error("non-final: Original Bitcoin escrows must be confirmed and CSV-mature before settlement.");
    }
    if(hex(await pass.getRawTransaction(lock.txid))!==roots.get(lock.txid))throw new Error("Bitcoin dispute escrow root differs from its verified package.");
    check();
   }
   await checkSponsorshipInputs(pass,parent,child);check();
   if(transactions.length===1&&!(await pass.getTxStatus(parent.id)).confirmed)
    throw new Error("The saved Bitcoin fee child requires its exact confirmed parent.");
   await checkBitcoinInputs(provider,parent);await checkBitcoinInputs(provider,child,parent);
   await authority(transactions.map(raw));check();
   await checkRetainedBitcoinInputs(o.keys.accountID,o.keys.recovery,value.feeAddress,[parent,child]);check();
   return target.broadcastTransaction(...transactions);
  };
  if(["getTxStatus","getRawTransaction","getTxOutspends","getChainTip"].includes(String(name)))return async(...args:unknown[])=>{
   check();
   try{const result=await (Reflect.get(target,name,target) as Function).apply(target,args);check();return result;}
   catch(error){check();if((error as {status?:number}).status!==404)o.abort.abort(error);throw error;}
  };
  const member=Reflect.get(target,name,target);return typeof member==="function"?member.bind(target):member;
 }});
 const points=locks.map(lock=>`${lock.txid}:${lock.vout}`);
 const plan:import("@arkade-os/sdk").ExitPackage={version:1,mode:"funded",network:CHAIN.sdk,createdAt:0,
  feeRate:value.feeRate,sweepAddress:value.feeAddress,totals:{txCount:2,totalFeeSats:value.feeSats,fundingRequiredSats:0,recoveredSats:0},
  vtxos:locks.map((lock,index)=>({outpoint:points[index],value:lock.value})),steps:[]};
 // Reuse the SDK's CSV continuation and interruption lifecycle. The guarded
 // sweep dispatches the exact approved 1P1C package; a second SDK phase checks
 // the child independently even when its parent had already confirmed.
 for(const steps of [[{kind:"sweep" as const,vtxo:points[0],txid:parent.id,hex:value.parent,dependsOnTxid:locks[0].txid,delay:{type:"seconds" as const,value:details(trade).delay}}],
  [{kind:"broadcast" as const,txid:child.id,hex:value.child}]]){
  for await(const event of new UnilateralExit.Executor({...plan,steps},provider,{signal:o.abort.signal,pollIntervalMs:2000})){
   check();o.progress(event);if(event.status==="failed")throw new Error(event.reason??"Bitcoin dispute execution paused.");
  }
 }
 const observation=await verified.observe(provider,check);check();
 if(observation.state!=="confirmed")throw new Error("The exact Bitcoin dispute payout and fee are not independently confirmed.");
 // This is Bitcoin evidence only. It cannot retire an Ark operation, clear
 // reservations or admit the marketplace's separately verified terminal state.
 return {summary,observation};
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
 const record=(await recoveryRecord(o.account,entityFor(value.packageID,raw(parent).id)))!;
 await checkRetainedBitcoinInputs(o.account,o.key,o.feeWallet.address,[raw(value.parent),raw(value.child)]);
 o.abort.signal.throwIfAborted();
 await o.replicas.checkpoint(record.event,record.parts);await acknowledgeRecovery(o.account,record.entity,record.event.id);
 o.abort.signal.throwIfAborted();await o.authority();o.abort.signal.throwIfAborted();
 return value;
}
function reservedFeeCoins(walletFees: Awaited<ReturnType<typeof feeRecords>>) {
 return new Set(walletFees.flatMap(value=>{
   const child=raw(value.child);return Array.from({length:child.inputsLength-1},(_,i)=>{const input=child.getInput(i+1);return `${hex(input.txid!)}:${input.index}`;});
  }));
}

async function reviewFeeBalance(records: BitcoinBroadcast[], feeWallet: OnchainWallet) {
 const reserved = reservedFeeCoins(records);
 const coins=await feeWallet.getCoins();
 return coins.reduce((balance,coin)=>{
  if(reserved.has(`${coin.txid}:${coin.vout}`)) balance.reserved+=coin.value;
  else if(coin.status.confirmed) balance.confirmed+=coin.value;
  else balance.pending+=coin.value;
  return balance;
 },{confirmed:0,pending:0,reserved:0});
}
export async function readBitcoinFees(account: string, key: Uint8Array, wallet: OnchainWallet) {
  const records = await feeRecords(account, key, wallet.address);
  return {
    sponsorships: feeSponsorships(records),
    balance: () => reviewFeeBalance(records, wallet).catch(() => undefined),
  };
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
 const packageID=packageIDFor(material),entity=entityFor(packageID,id),saved=await recoveryRecord(account,entity);let value:BitcoinBroadcast;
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
  // The public SDK has no bumpAnchor exclusion argument. This public-method
  // view removes journal-reserved fee coins; SDK selection/signing is unchanged.
  // Uncertain and unsent children retain their reservations across restoration.
  const reserved=reservedFeeCoins(walletFees);
  const eligible=Object.create(o.feeWallet) as OnchainWallet;
  let confirmedSats = 0, pendingSats = 0, reservedSats = 0;
  eligible.getCoins = async () => {
   const coins = await o.feeWallet.getCoins();
   const available = coins.filter(coin => !reserved.has(`${coin.txid}:${coin.vout}`));
   confirmedSats = available.reduce((sum, coin) => sum + (coin.status.confirmed ? coin.value : 0), 0);
   pendingSats = available.reduce((sum, coin) => sum + (coin.status.confirmed ? 0 : coin.value), 0);
   reservedSats = coins.reduce((sum, coin) => sum + (reserved.has(`${coin.txid}:${coin.vout}`) ? coin.value : 0), 0);
   return available;
  };
  let original:string,child:string;
  try{[original,child]=await eligible.bumpAnchor(parent,o.feeRate);}
  catch(error){
   if(error instanceof Error&&error.message==="Insufficient funds")
    throw new Error(`Insufficient funds for the Bitcoin network fee. Available: ${confirmedSats} confirmed sats. Awaiting confirmation: ${pendingSats} sats. Reserved for saved fee transactions: ${reservedSats} sats. ${pendingSats ? "Wait for the pending payment to confirm, then retry." : "Send a separate Bitcoin payment to the fee funding address shown here. Once it confirms, retry."} Use the same saved output and fee budget.`);
   throw error;
  }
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
 if(!saved){await o.verifyFee?.(value.child,prevouts);await checkRetainedBitcoinInputs(account,key,destination,[raw(parent),tx]);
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
// SDK selection/signing, local reservations and strict fee backups are unchanged.
export async function previewExitFees(o:Omit<Options,"material">,items:{material:ExitMaterial;parent?:string}[]){
 if(!items.length||items.length>3||!o.feeBudget)throw new Error("Select at most three exact saved inputs and an explicit total fee limit.");
 const known=new Map<string,Transaction>(),parents=new Map<string,{parent:string;material:ExitMaterial}>(),missing=new Set<string>();
 let fixedFees=0;
 const remember=(tx:Transaction)=>{
  const previous=known.get(tx.id);
  if(previous&&hex(previous.unsignedTx)!==hex(tx.unsignedTx))throw new Error("Saved fee ancestry conflicts.");
  if(!previous||!previous.isFinal)known.set(tx.id,tx);
 };
 for(const {material,parent}of items){
  const graph=await verifyExitGraph(material);
  if(graph.sweepAddress!==o.feeWallet.address)throw new Error("Fee funding must use this executor's saved wallet destination.");
  for(const [id,source]of Object.entries(material.roots)){
   remember(raw(source));
   if(missing.has(id))continue;
   try{await o.provider.getTxStatus(id);}
   catch(error){
    if((error as {status?:number}).status!==404)throw error;
    missing.add(id);
    const root=await signedRoot({...o,material},id);remember(root.signed);fixedFees+=Number(root.fee);
    if(root.fee<BigInt(Math.ceil(o.feeRate*root.signed.vsize))){
     if(!hasAnchor(root.signed))throw new Error("Saved root requires unsupported fee replacement. Retain its exact bytes.");
     parents.set(id,{parent:root.signed.hex,material});
    }
   }
  }
  for(const step of graph.steps)if(step.kind==="bump"){
   const tx=raw(step.parentHex);remember(tx);if(!parents.has(tx.id))parents.set(tx.id,{parent:step.parentHex,material});
  }
  if(parent){const tx=raw(parent);remember(tx);parents.set(tx.id,{parent,material});}
 }
 if(parents.size>128||fixedFees>o.maxFee)throw new Error("The selected recovery exceeds its bounded package/fee limit.");
 const budget={id:o.feeBudget.id,limit:o.maxFee-fixedFees};
 if(budget.limit<1)throw new Error("Separate fee funding is required for these exact packages.");
 const unavailable=async(id:string)=>{
  if(missing.has(id))return true;
  try{await o.provider.getTxStatus(id);return false;}
  catch(error){if((error as {status?:number}).status!==404)throw error;missing.add(id);return true;}
 };
 const construction=new Proxy(o.provider,{get(target,name){
  if(name==="getRawTransaction")return async(id:string)=>known.has(id)&&await unavailable(id)?unhex(known.get(id)!.hex):o.provider.getRawTransaction(id);
  if(name==="getTxOutspends")return async(id:string)=>known.has(id)&&await unavailable(id)?Array.from({length:known.get(id)!.outputsLength},()=>({spent:false})):o.provider.getTxOutspends(id);
  if(name==="broadcastTransaction")return async()=>{throw new Error("Fee preparation cannot broadcast Bitcoin.");};
  const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
 }});
 const packages=[];
 for(const {parent,material}of parents.values()){
  const tx=raw(parent);
  try{if((await o.provider.getTxStatus(tx.id)).confirmed)continue;}catch(error){if((error as {status?:number}).status!==404)throw error;}
  const prevouts:Record<string,string>={};
  for(let i=0;i<tx.inputsLength;i++){const id=hex(tx.getInput(i).txid!);prevouts[id]=known.get(id)?.hex??hex(await o.provider.getRawTransaction(id));}
  await verifyBitcoinRoot(parent,prevouts,o.feeWallet.address);
  const fee=await feeChild({...o,material,provider:construction,feeBudget:budget,
   verifyFee:(child,roots)=>verifyBitcoinRoot(child,roots,o.feeWallet.address)},parent);
  packages.push({material,parent:fee.parent,child:fee.child,fee:fee.fee});
 }
 return {packages,fixedFees,budget,totalFee:fixedFees+packages.reduce((sum,value)=>sum+value.fee,0)};
}
export async function executeSavedExit(o:Options){return executeVerifiedExit(o,await verifyExitGraph(o.material));}
async function executeVerifiedExit(o:Options,pkg:import("@arkade-os/sdk").ExitPackage){
 const {account,key,replicas,material,provider,abort}=o;
 if(pkg.sweepAddress!==o.feeWallet.address||pkg.mode!=="graph"||pkg.network!==CHAIN.sdk||!Number.isSafeInteger(o.maxFee)||o.maxFee<0||!Number.isFinite(o.feeRate)||o.feeRate<1)
  throw new Error("Bitcoin recovery needs its exact wallet destination, fee rate and explicit fee limit.");
 const lightning=o.lightning&&o.records?await lightningExitPolicy(material,o.records,o.lightning.identity):undefined;
 if(pkg.vtxos[0].path?.startsWith("vhtlc")&&!lightning)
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
 for(const input of exitInputs(material)){
  let targetExists=false;
  try{await provider.getTxStatus(input.outpoint.split(":")[0]);targetExists=true;}catch(error){if((error as {status?:number}).status!==404)throw error;}
  if(targetExists){
   const [id,index]=input.outpoint.split(":"),spend=(await provider.getTxOutspends(id))[Number(index)],sweep=pkg.steps.find(step=>step.kind==="sweep");
   if(!spend||spend.spent&&(material.kind==="escrow"||sweep?.kind!=="sweep"||spend.txid!==sweep.txid))throw new Error("Bitcoin recovery output is already spent by another transaction.");
  }
 }
 if(lightning?.kind==="claim"){
  const sweep=pkg.steps.find(step=>step.kind==="sweep")!;
  try{await provider.getTxStatus(sweep.txid);}catch(error){
   if((error as {status?:number}).status!==404)throw error;
   lightning.beforeBroadcast((await provider.getChainTip()).time*1000); // Avoid new ancestor fees for an already unsafe claim.
  }
 }
 const unspent=(tx:Transaction,parent?:Transaction)=>checkBitcoinInputs(provider,tx,parent);
 const feeWallet:ExitFeeWallet={async bumpAnchor(parent){
  const value=await feeChild(o,parent);approved.set(raw(parent).id,value);return [parent,value.child];
 }};
 const guarded=new Proxy(provider,{get(target,name){
  if(name==="getTxStatus")return async(id:string)=>{try{return await provider.getTxStatus(id);}catch(error){if((error as {status?:number}).status!==404)abort.abort(error);throw error;}};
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
   return provider.broadcastTransaction(...transactions);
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
 for await(const event of executor){o.progress(event);if(event.status==="failed")throw new Error(event.reason??"Bitcoin recovery paused.");}
 await check();
 // Escrow packages end at the unchanged contract, never at a seller refund.
 for(const input of exitInputs(material)){
  const [id,index]=input.outpoint.split(":"),target=await provider.getTxStatus(id);
  if(!target.confirmed)throw new Error("Bitcoin recovery output has not confirmed.");
  const spend=(await provider.getTxOutspends(id))[Number(index)],sweep=pkg.steps.find(step=>step.kind==="sweep");
  if(!spend||material.kind==="escrow"&&spend.spent||material.kind==="exit"&&(!spend.spent||sweep?.kind!=="sweep"||spend.txid!==sweep.txid))throw new Error("Bitcoin recovery output is already spent by a different transaction.");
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
  const {steps} = readExitPackage(material);
  const sweep = steps.find(step => step.kind === "sweep");
  const sweepFee = sweep ? material.value - Number(raw(sweep.hex).getOutput(0).amount) : 0;
  const savedFees = sponsorships.filter(value => value.outpoint === material.outpoint);
  const packageID = savedFees.length ? packageIDFor(material) : undefined;
  return {
    outpoint: material.outpoint, kind, value: material.value, sweepFee,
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
