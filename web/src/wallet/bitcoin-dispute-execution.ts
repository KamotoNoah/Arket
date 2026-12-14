import {Transaction,type OnchainProvider,type IntentRepository} from "@arkade-os/sdk";
import {hex,unhex} from "../protocol";
import {queueRecovery,recoveryRecord,recoveryDigest,acknowledgeRecovery,sameRecoveryValue} from "./recovery-store";
import {decodeRecovery} from "./recovery";
import type {RecoveryReplicas} from "./recovery";
import {bitcoinDisputeTemplate,bitcoinDisputeFeeBytes,bitcoinExitTotal,verifyBitcoinDispute,verifyBitcoinAuthorization,type BitcoinDisputePackage} from "./bitcoin-dispute";
import {details,binding,participant,payoutExecutor,checkpointTrade,rulingDigest,payouts} from "../trade/model";
import {tradeIdentity,escrowKey,signTrade,type WalletKeys} from "./keys";
import {SingleKey} from "@arkade-os/sdk";
import {psbtString, financialPSBT, selectedInputs} from "./psbt";
import type {tradeCommands} from "./trade-runtime";
import type {EscrowExitMaterial} from "./escrow-exit";
import type {Trade} from "../protocol";
import {localFinancialReservations, recipientAuthorizationOnly, type FinancialOperation} from "./financial";
import {reservedInputs} from "./input-exclusions";
import {preparationID, type BitcoinDisputePreparation, feeRecords, checkRetainedBitcoinInputs} from "./bitcoin-recovery";

import {prepareExitFees,type ExitFundingSession,type ExitFunding} from "./bitcoin-exit-funding";
export type {ExitFunding} from "./bitcoin-exit-funding";

const raw=(value:string)=>Transaction.fromRaw(unhex(value));
async function disputeInputReservations(o:{keys:WalletKeys;trade:Trade;intents:Pick<IntentRepository,"getLockedVtxoOutpoints">;current:()=>void}){
 const operations=await localFinancialReservations(o.keys.accountID,o.keys.recovery);o.current();
 const d=details(o.trade);
 // The ordinary release's recipient-only shares cannot submit or finalize.
 // Recognize only that same trade/generation and the two exact escrow inputs;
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
export type BitcoinDisputeReview={id:string;feeSats:number;ancestorFeeSats:number;totalFeeSats:number;feeRate:number;feeAddress:string;awards:{owner:string;sats:number}[]};
const preparationReview=(p:BitcoinDisputePreparation):BitcoinDisputeReview=>{
 const awards=payouts(p.trade);
 return {id:recoveryDigest({id:p.id,ancestors:p.ancestors}),feeSats:p.feeSats,ancestorFeeSats:p.ancestors!.feeSats,totalFeeSats:bitcoinExitTotal(p.feeSats,p.ancestors!.feeSats),feeRate:p.feeRate,feeAddress:p.feeAddress,
  awards:(["buyer","seller","arbiter"] as const).map(owner=>({owner,sats:Number(awards.find(out=>(out.owner??"arbiter")===owner)?.amount??0n)}))};
};
async function retainedPreparation(keys:WalletKeys,trade:Trade){
 const saved=await recoveryRecord(keys.accountID,`bitcoin-preparation:${trade.id}`);
 if(!saved){
  for(const phase of ["review","signed"])if(await recoveryRecord(keys.accountID,`bitcoin-preparation:${trade.id}:${phase}`))
   throw new Error("Restore the exact saved Bitcoin preparation before continuing this payment.");
  return;
 }
 const record=decodeRecovery(keys.recovery,saved.event,saved.parts),p=record.payload.preparation as BitcoinDisputePreparation;
 if(record.payload.kind!=="bitcoin-dispute-preparation"||!p||p.id!==preparationID(p)||p.trade.id!==trade.id||
  hex(financialPSBT(p.parent).unsignedTx)!==hex(bitcoinDisputeTemplate({...trade,details:JSON.stringify({...details(trade),rulingConsents:details(p.trade).rulingConsents})}).unsignedTx)||rulingDigest(details(p.trade).ruling!)!==rulingDigest(details(trade).ruling!))
  throw new Error("Bitcoin dispute preparation differs from the current ruling. Keep the exact saved records.");
 let latest=saved;
 const feePlan=record.payload.feePlan;
 for(const [phase,kind]of [["review","bitcoin-dispute-review"],["signed","bitcoin-dispute-signature"]] as const){
  const savedPhase=await recoveryRecord(keys.accountID,`${saved.entity}:${phase}`);if(!savedPhase)continue;
  const step=decodeRecovery(keys.recovery,savedPhase.event,savedPhase.parts);
  if(step.revision!==1||step.parent!==null||step.payload.kind!==kind||step.payload.preparation!==p.id)throw new Error("Bitcoin preparation phase differs from its exact plan.");
  if(phase==="review"){
   p.ancestors=step.payload.ancestors as NonNullable<BitcoinDisputePreparation["ancestors"]>;
   if(feePlan!==undefined&&feePlan!==recoveryDigest({ancestors:p.ancestors,standaloneRoots:step.payload.standaloneRoots}))
    throw new Error("The saved unilateral exit fees differ from the original review.");
  }
  else p.peer=step.payload.peer as string;
  latest=savedPhase;
 }
 if(!p.ancestors&&(p.peer||details(trade).bitcoin))throw new Error("Restore the original unilateral exit fee review before continuing.");
 return {saved:latest,p,feePlan};
}
// Placeholder witnesses size the payout exactly. They are never retained as executable bytes.
export async function prepareBitcoinDispute(o:ExitFundingSession&{trade:Trade;materials:EscrowExitMaterial[]}):Promise<BitcoinDisputeReview|{funding:ExitFunding}>{
 o.current();
 const retained=await retainedPreparation(o.keys,o.trade);o.current();
 if(retained?.p.ancestors){
  await reviewedAncestors(o.keys,o.trade,retained.p.feeAddress,retained.p.ancestors);o.current();
  return preparationReview(retained.p);
 }
 const trade=o.trade,d=details(trade);
 if(!retained&&d.bitcoin)throw new Error("Restore the exact saved Bitcoin preparation before continuing this accepted payment.");
 // The template verifies the ruling and selected consent. Bind that executor
 // to this wallet before collecting fees.
 if(tradeIdentity(o.keys,trade.id).actor!==participant(trade,payoutExecutor(trade,d),d).actor)
  throw new Error("Only the designated trader can prepare this unilateral exit.");
 const parent=bitcoinDisputeTemplate(trade);
 const source=structuredClone(retained?.p.materials??o.materials);
 if(source.length!==2)throw new Error("Restore both exact escrow exit packages first.");
 // Discovery order can vary. The signed lock order and any retained
 // preparation stay fixed, including which output owns a shared ancestor.
 const materials=d.locks.map((lock,i)=>{
  const point=`${lock.txid}:${lock.vout}`,material=retained?source[i]:source.find(m=>m.outpoint===point);
  if(!material||material.outpoint!==point||material.script!==lock.script||material.value!==lock.value||!sameRecoveryValue(material.escrow,binding(trade,lock.role,d)))
   throw new Error("Bitcoin preparation changes an original escrow.");
  return material;
 });
 const parentPSBT=psbtString(parent);
 for(let i=0;i<parent.inputsLength;i++){const [control,script]=parent.getInput(i).tapLeafScript![0];parent.updateInput(i,{finalScriptWitness:[new Uint8Array(64),new Uint8Array(64),script.slice(0,-1),new Uint8Array([control.version,...control.internalKey,...control.merklePath.flatMap(value=>[...value])])]});}
 const {accountID:account,recovery:key}=o.keys,feeAddress=o.feeWallet.address;
 const entity=`bitcoin-preparation:${trade.id}`,checkpoint={retryUnavailable:o.abort.signal};
 const scope=recoveryDigest({kind:"unilateral-exit-fees",trade:trade.id,generation:d.generation,ruling:rulingDigest(d.ruling!),parent:parent.id,feeAddress});
 const plan=await prepareExitFees(o,materials,parent,scope,retained);o.current();
 if(plan.funding)return {funding:plan.funding};
 const {ancestors,standaloneRoots}=plan;
 let p=retained?.p;
 if(!p){
  p={id:"",trade:checkpointTrade(trade),parent:parentPSBT,...plan.payout,materials};p.id=preparationID(p);
  await queueRecovery(account,key,entity,{kind:"bitcoin-dispute-preparation",preparation:p,feePlan:recoveryDigest({ancestors,standaloneRoots})},false,o.current);o.current();
 }
 const preparation=(await recoveryRecord(account,entity))!;
 await o.replicas.checkpoint(preparation.event,preparation.parts,checkpoint);o.current();await acknowledgeRecovery(account,entity,preparation.event.id);o.current();
 p={...p,ancestors};
 await queueRecovery(account,key,`${entity}:review`,{kind:"bitcoin-dispute-review",preparation:p.id,ancestors:p.ancestors,standaloneRoots},false,o.current);o.current();
 return preparationReview(p);
}

export async function approveBitcoinDispute(o:{keys:WalletKeys;trade:Trade;id:string;replicas:RecoveryReplicas;provider:OnchainProvider;intents:Pick<IntentRepository,"getLockedVtxoOutpoints">;current:()=>void;commands:ReturnType<typeof tradeCommands>}){
 const retained=await retainedPreparation(o.keys,o.trade);o.current();
 if(!retained||!retained.p.ancestors||preparationReview(retained.p).id!==o.id)throw new Error("Bitcoin fee review changed. Open the exact saved review before approval.");
 let {p,saved}=retained;
 const reviewed=await reviewedAncestors(o.keys,o.trade,p.feeAddress,p.ancestors!);o.current();
 const {allTransactions:transactions}=orderExitGroups([...reviewed,{parent:financialPSBT(p.parent).hex,child:p.child}]);
 const rate=await o.provider.getFeeRate();if(typeof rate!=="number"||!Number.isFinite(rate)||rate<1||rate>p.feeRate)throw new Error("Bitcoin fees changed or are unavailable. The saved payment was not replaced.");o.current();
 const checkpoint=async()=>{await o.replicas.checkpoint(saved.event,saved.parts);o.current();await acknowledgeRecovery(o.keys.accountID,saved.entity,saved.event.id);o.current();};
 await checkpoint();
 if(!p.peer){
  const key=escrowKey(o.keys,o.trade.id,details(o.trade).generation);
  try{const signed=await SingleKey.fromPrivateKey(key).sign(financialPSBT(p.parent));o.current();p={...p,peer:psbtString(signed)};}
  finally{key.fill(0);}
  saved=await queueRecovery(o.keys.accountID,o.keys.recovery,`bitcoin-preparation:${o.trade.id}:signed`,{kind:"bitcoin-dispute-signature",preparation:p.id,peer:p.peer},false,o.current);o.current();await checkpoint();
 }
 const inputs=new Set(transactions.flatMap(selectedRawInputs));
 const reserved=await disputeInputReservations(o);o.current();
 if(reserved.some(point=>inputs.has(`${point.txid}:${point.vout}`)))throw new Error("Bitcoin payment inputs are reserved by another saved operation.");
 await checkRetainedBitcoinInputs(o.keys.accountID,o.keys.recovery,p.feeAddress,transactions);o.current();
 const proposal={generation:details(p.trade).generation,ruling:rulingDigest(details(p.trade).ruling!),parent:p.peer!,child:p.child,feeSats:p.feeSats,feeRate:p.feeRate,feeAddress:p.feeAddress,feeRoots:p.feeRoots,ancestors:p.ancestors};
 const trade=details(o.trade).bitcoin?o.trade:await o.commands.post(o.trade,"bitcoin",{bitcoin:proposal});o.current();
 const authorization=verifyBitcoinAuthorization(trade);
 if(!authorization||authorization.child!==p.child||authorization.ruling!==proposal.ruling||authorization.feeSats!==p.feeSats||authorization.feeRate!==p.feeRate||authorization.feeAddress!==p.feeAddress||recoveryDigest(authorization.ancestors!)!==recoveryDigest(p.ancestors!)||hex(financialPSBT(authorization.parent).unsignedTx)!==hex(financialPSBT(p.parent).unsignedTx))throw new Error("Bitcoin signing reply differs from the exact approved payment.");
 const parent=financialPSBT(authorization.parent);parent.finalize();
 const value:BitcoinDisputePackage={format:"arket.bitcoin-dispute.v1",trade:trade.id,generation:proposal.generation,ruling:proposal.ruling,parent:parent.hex,child:p.child,feeSats:p.feeSats,feeRate:p.feeRate,feeAddress:p.feeAddress,materials:p.materials,feeRoots:p.feeRoots,feeConsent:{actor:tradeIdentity(o.keys,trade.id).actor,signature:""}};
 value.feeConsent.signature=signTrade(bitcoinDisputeFeeBytes(value),o.keys,trade.id);
 await checkpointBitcoinOutcome(o,trade,value);
 return {trade,value,id:recoveryDigest(value)};
}
export async function checkpointBitcoinOutcome(o:{keys:WalletKeys;replicas:RecoveryReplicas;current:()=>void},trade:Trade,value:BitcoinDisputePackage){
 await verifyBitcoinDispute(trade,value);o.current();
 const record=await queueRecovery(o.keys.accountID,o.keys.recovery,`bitcoin-outcome:${trade.id}:${recoveryDigest(value)}`,{kind:"bitcoin-dispute-delivery",package:value},false,o.current);o.current();
 await o.replicas.checkpoint(record.event,record.parts);o.current();await acknowledgeRecovery(o.keys.accountID,record.entity,record.event.id);o.current();
 const context=await queueRecovery(o.keys.accountID,o.keys.recovery,`trade-context:${trade.id}`,{kind:"trade-context",trade:checkpointTrade(trade)},false,o.current);
 await o.replicas.checkpoint(context.event,context.parts);o.current();await acknowledgeRecovery(o.keys.accountID,context.entity,context.event.id);
 o.current();
}
async function reviewedAncestors(keys:WalletKeys,trade:Trade,feeAddress:string,ancestors:NonNullable<BitcoinDisputePreparation["ancestors"]>){
 const review=await recoveryRecord(keys.accountID,`bitcoin-preparation:${trade.id}:review`);
 if(!review)throw new Error("Bitcoin fee review is missing.");
 const record=decodeRecovery(keys.recovery,review.event,review.parts);
 if(record.payload.kind!=="bitcoin-dispute-review"||!sameRecoveryValue(record.payload.ancestors,ancestors)||!Array.isArray(record.payload.standaloneRoots))throw new Error("Bitcoin handoff differs from the exact fee review.");
 const fees=await feeRecords(keys.accountID,keys.recovery,feeAddress);
 const reviewedFees=new Map(fees.filter(f=>f.budget?.id===ancestors.budget.id).map(f=>[raw(f.child).id,f]));
 const groups:{parent:string;child?:string}[]=record.payload.standaloneRoots.map((parent:string)=>({parent}));
 for(const id of ancestors.children){
  const fee=reviewedFees.get(id);
  if(!fee)throw new Error("Bitcoin handoff requires the saved ancestor fee transactions.");
  groups.push({parent:fee.parent,child:fee.child});
 }
 return groups;
}
function orderExitGroups(groups:{parent:string;child?:string}[]){
 const transactions=groups.map(g=>g.child?[raw(g.parent),raw(g.child)]:[raw(g.parent)]);
 // A shared ancestry graph can be discovered in a different order for
 // each escrow. Preserve each atomic parent/child pair while ordering groups.
 const owner=new Map<string,number>();
 const dependencies=transactions.map((txs,i)=>{
  for(const tx of txs){
   if(owner.has(tx.id))throw new Error("A Bitcoin transaction appears twice in the handoff.");
   owner.set(tx.id,i);
  }
  return txs.flatMap(tx=>Array.from({length:tx.inputsLength},(_,k)=>hex(tx.getInput(k).txid!)));
 });
 const ordered:typeof groups=[],done=new Set<number>(),visiting=new Set<number>();
 function add(i:number){
  if(done.has(i))return;
  if(visiting.has(i))throw new Error("Bitcoin handoff dependencies conflict.");
  visiting.add(i);
  for(const id of dependencies[i]){const parent=owner.get(id);if(parent!==undefined&&parent!==i)add(parent);}
  visiting.delete(i);done.add(i);ordered.push(groups[i]);
 }
 groups.forEach((_,i)=>add(i));
 const allTransactions=transactions.flat();
 const inputs=allTransactions.flatMap(selectedRawInputs);
 if(new Set(inputs).size!==inputs.length)throw new Error("The unilateral exit would spend the same input twice.");
 return {ordered,allTransactions};
}
export async function handoffBitcoinDispute(o:{keys:WalletKeys;trade:Trade;value:BitcoinDisputePackage;commands:ReturnType<typeof tradeCommands>;current:()=>void;intents:Pick<IntentRepository,"getLockedVtxoOutpoints">}){
 const auth=verifyBitcoinAuthorization(o.trade);
 const groups=await reviewedAncestors(o.keys,o.trade,auth.feeAddress,auth.ancestors!);
 await verifyBitcoinDispute(o.trade,o.value);
 groups.push({parent:o.value.parent,child:o.value.child});
 const {ordered,allTransactions}=orderExitGroups(groups);
 const inputs=new Set(allTransactions.flatMap(selectedRawInputs));
 const blocked=await disputeInputReservations(o);
 if(blocked.some(point=>inputs.has(`${point.txid}:${point.vout}`)))throw new Error("Bitcoin handoff inputs overlap another saved operation.");
 await checkRetainedBitcoinInputs(o.keys.accountID,o.keys.recovery,auth.feeAddress,allTransactions);o.current();
 const accepted=await o.commands.post(o.trade,"handoff_bitcoin",{bitcoinHandoff:{operation:auth.operation,groups:ordered}});
 if(!details(accepted).bitcoin?.handoff||verifyBitcoinAuthorization(accepted).operation!==auth.operation)throw new Error("Bitcoin handoff receipt is unavailable. Check the saved payment.");
 return accepted;
}
function selectedRawInputs(tx:Transaction){return Array.from({length:tx.inputsLength},(_,index)=>{const input=tx.getInput(index);return `${hex(input.txid!)}:${input.index}`;});}
