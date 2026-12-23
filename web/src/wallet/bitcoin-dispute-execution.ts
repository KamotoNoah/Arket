import {SingleKey,type Transaction,type OnchainProvider} from "@arkade-os/sdk";
import {hex} from "../protocol";
import {queueRecovery,recoveryRecord,checkpointRecovery,sameRecoveryValue} from "./recovery-store";
import {recoveryDigest,decodeRecovery,type RecoveryReplicas} from "./recovery";
import {bitcoinDisputeTemplate,bitcoinDisputeFeeBytes,bitcoinExitTotal,verifyBitcoinDispute,verifyBitcoinAuthorization,type BitcoinDisputePackage} from "./bitcoin-dispute";
import {details,binding,participant,payoutExecutor,checkpointTrade,rulingDigest,payouts} from "../trade/model";
import {tradeIdentity,escrowKey,signTrade,type WalletKeys} from "./keys";
import {rawTx,psbtString, financialPSBT, parseSubmit} from "./psbt";
import type {tradeCommands} from "./trade-runtime";
import type {EscrowExitMaterial} from "./escrow-exit";
import type {Trade} from "../protocol";
import {localFinancialReservations, recipientAuthorizationOnly, type FinancialOperation} from "./financial";
import {reservedInputs,type FinancialLocks} from "./input-exclusions";
import {bitcoinPreparation, packageIDFor, type BitcoinDisputePreparation, feeRecords, checkRetainedBitcoinInputs} from "./bitcoin-recovery";

import {prepareExitFees,type ExitFundingSession,type ExitFunding} from "./bitcoin-exit-funding";

type DisputeSession={keys:WalletKeys;trade:Trade;intents:{getLockedVtxoOutpoints:FinancialLocks};current:()=>void;onStage?:(message:string)=>void};
async function disputeInputReservations(o:DisputeSession,ancestors:ReadonlySet<string>){
 const operations=await localFinancialReservations(o.keys.accountID,o.keys.recovery);o.current();
 const d=details(o.trade);
 // The ordinary release's recipient-only shares cannot submit or finalize.
 // Recognize only that same trade/generation and the two exact escrow inputs;
 // retain its signatures/exclusion everywhere else, including ordinary sends.
 const exception=(values:FinancialOperation[])=>{
 const approvals=values.filter(operation=>{
  if(!recipientAuthorizationOnly(operation))return false;
  const saved=operation.stages.get("submit");if(saved?.stage!=="submit"||saved.protocol!=="arket.market.v1")return false;
  const approval=saved.payment!,old=details(approval.snapshot),inputs=parseSubmit(saved.request).inputs;
  return approval.member.id===o.trade.id&&approval.snapshot.id===o.trade.id&&approval.member.generation===d.generation&&old.generation===d.generation&&
   approval.member.actor===participant(o.trade,"buyer").actor&&old.outcome===undefined&&sameRecoveryValue(old.locks,d.locks)&&
   inputs.length===d.locks.length&&inputs.every(input=>d.locks.some(lock=>input.txid===lock.txid&&input.vout===lock.vout&&input.script===lock.script&&input.value===BigInt(lock.value)));
 });
 return approvals.length===1?approvals[0].id:undefined;
 };
 const except=exception(operations);
 // retainedPreparation verified this receipt against the original escrow.
 // Only the unrolling parents can replay it, never the payout or fee children.
 const replay=o.trade.maker_role==="seller"&&d.executor==="seller"&&d.pairingConsent
  ?{consent:d.pairingConsent,ancestors}:undefined;
 const locked=await o.intents.getLockedVtxoOutpoints(except,replay);o.current();
 // Native reads may overlap a newly retained finalize or another operation.
 const latest=await localFinancialReservations(o.keys.accountID,o.keys.recovery);o.current();
 return [...locked,...reservedInputs(latest,exception(latest)===except?except:undefined)];
}
export type BitcoinDisputeReview={id:string;steps:number;feeSats:number;ancestorFeeSats:number;totalFeeSats:number;feeRate:number;feeAddress:string;awards:{owner:string;sats:number}[]};
const preparationReview=(p:BitcoinDisputePreparation,id:string):BitcoinDisputeReview=>{
 const awards=payouts(p.trade);
 return {id,steps:p.standaloneRoots.length+p.ancestors.children.length+1,feeSats:p.feeSats,ancestorFeeSats:p.ancestors.feeSats,totalFeeSats:bitcoinExitTotal(p.feeSats,p.ancestors.feeSats),feeRate:p.feeRate,feeAddress:p.feeAddress,
  awards:(["buyer","seller","arbiter"] as const).map(owner=>({owner,sats:Number(awards.find(out=>(out.owner??"arbiter")===owner)?.amount??0n)}))};
};
type CheckpointSession={keys:WalletKeys;replicas:RecoveryReplicas;current:()=>void};
async function retainedPreparation(keys:WalletKeys,trade:Trade){
 const entity=`bitcoin-preparation:${trade.id}`;
 const saved=await recoveryRecord(keys.accountID,entity);
 const signed=await recoveryRecord(keys.accountID,`${entity}:signed`);
 if(!saved){
  if(signed||details(trade).bitcoin)throw new Error("Restore the exact saved Bitcoin preparation before continuing this payment.");
  return;
 }
 const {p,id}=bitcoinPreparation(decodeRecovery(keys.recovery,saved.event,saved.parts));
 const original=details(p.trade),current=details(trade);
 const template=bitcoinDisputeTemplate({...trade,details:JSON.stringify({...current,rulingConsents:original.rulingConsents})});
 if(p.trade.id!==trade.id||hex(financialPSBT(p.parent).unsignedTx)!==hex(template.unsignedTx)||
    rulingDigest(original.ruling!)!==rulingDigest(current.ruling!))
  throw new Error("Bitcoin dispute preparation differs from the current ruling. Keep the exact saved records.");
 bitcoinExitTotal(p.feeSats,p.ancestors.feeSats);
 let peer:string|undefined;
 if(signed){
  const step=decodeRecovery(keys.recovery,signed.event,signed.parts);
  if(step.revision!==1||step.parent!==null||step.entity!==signed.entity||step.payload.kind!=="bitcoin-dispute-signature"||
     step.payload.preparation!==id||typeof step.payload.peer!=="string"||!step.payload.peer)
   throw new Error("Bitcoin signature differs from its exact plan.");
  peer=step.payload.peer;
 }
 return {saved,signed,p,id,peer};
}
// Placeholder witnesses size the payout exactly. They are never retained as executable bytes.
export async function prepareBitcoinDispute(o:ExitFundingSession&{trade:Trade;materials:EscrowExitMaterial[]}):Promise<BitcoinDisputeReview|{funding:ExitFunding}>{
 o.current();
 const retained=await retainedPreparation(o.keys,o.trade);o.current();
 if(retained){
  o.onStage?.("Checking your saved fee plan…");
  await reviewedAncestors(o.keys,retained.p);o.current();
  if(retained.saved.pending){
   o.onStage?.("Backing up your fee plan…");
   await checkpointRecovery(o.keys.accountID,retained.saved,o,o.abort.signal);
  }
  return preparationReview(retained.p,retained.id);
 }
 const trade=o.trade,d=details(trade);
 // The template verifies the ruling and selected consent. Bind that executor
 // to this wallet before collecting fees.
 if(tradeIdentity(o.keys,trade.id).actor!==participant(trade,payoutExecutor(trade,d),d).actor)
  throw new Error("Only the designated trader can prepare this unilateral exit.");
 const parent=bitcoinDisputeTemplate(trade);
 const source=structuredClone(o.materials);
 if(source.length!==2)throw new Error("Restore both exact escrow exit packages first.");
 // Discovery order can vary. The signed lock order and any retained
 // preparation stay fixed, including which output owns a shared ancestor.
 const materials=d.locks.map(lock=>{
  const point=`${lock.txid}:${lock.vout}`,material=source.find(m=>m.outpoint===point);
  if(!material||material.outpoint!==point||material.script!==lock.script||material.value!==lock.value||!sameRecoveryValue(material.escrow,binding(trade,lock.role,d)))
   throw new Error("Bitcoin preparation changes an original escrow.");
  return material;
 });
 const parentPSBT=psbtString(parent);
 for(let i=0;i<parent.inputsLength;i++){const [control,script]=parent.getInput(i).tapLeafScript![0];parent.updateInput(i,{finalScriptWitness:[new Uint8Array(64),new Uint8Array(64),script.slice(0,-1),new Uint8Array([control.version,...control.internalKey,...control.merklePath.flatMap(value=>[...value])])]});}
 const {accountID:account,recovery:key}=o.keys,feeAddress=o.feeWallet.address;
 const entity=`bitcoin-preparation:${trade.id}`;
 const scope=recoveryDigest({kind:"unilateral-exit-fees",trade:trade.id,generation:d.generation,ruling:rulingDigest(d.ruling!),parent:parent.id,feeAddress});
 const plan=await prepareExitFees(o,materials,parent,scope);o.current();
 if(plan.funding)return {funding:plan.funding};
 const {ancestors,standaloneRoots,payout}=plan;
 const p:BitcoinDisputePreparation={trade:checkpointTrade(trade),parent:parentPSBT,...payout,materials,ancestors,standaloneRoots};
 o.onStage?.("Backing up your fee plan…");
 const id=recoveryDigest(p);
 const saved=await queueRecovery(account,key,entity,{kind:"bitcoin-dispute-preparation",id,preparation:p},false,o.current);
 await checkpointRecovery(o.keys.accountID,saved,o,o.abort.signal);
 return preparationReview(p,id);
}

export async function approveBitcoinDispute(o:DisputeSession&{id:string;replicas:RecoveryReplicas;provider:OnchainProvider;commands:ReturnType<typeof tradeCommands>}){
 o.onStage?.("Rechecking the payout and network fees…");
 const retained=await retainedPreparation(o.keys,o.trade);o.current();
 if(!retained||retained.id!==o.id)throw new Error("Bitcoin fee review changed. Open the exact saved review before approval.");
 const {p,saved,signed,id}=retained;
 let {peer}=retained;
 const reviewed=await reviewedAncestors(o.keys,p);o.current();
 const {allTransactions:transactions,ancestors}=orderExitGroups(reviewed,{parent:financialPSBT(p.parent).hex,child:p.child});
 const rate=await o.provider.getFeeRate();if(typeof rate!=="number"||!Number.isFinite(rate)||rate<1||rate>p.feeRate)throw new Error("Bitcoin fees changed or are unavailable. The saved payment was not replaced.");o.current();
 o.onStage?.("Saving your approval and verifying backups…");
 await checkpointRecovery(o.keys.accountID,saved,o);
 if(signed)await checkpointRecovery(o.keys.accountID,signed,o);
 else{
  const key=escrowKey(o.keys,o.trade.id,details(o.trade).generation);
  try{peer=psbtString(await SingleKey.fromPrivateKey(key).sign(financialPSBT(p.parent)));o.current();}
  finally{key.fill(0);}
  const signature=await queueRecovery(o.keys.accountID,o.keys.recovery,`${saved.entity}:signed`,
   {kind:"bitcoin-dispute-signature",preparation:id,peer},false,o.current);
  await checkpointRecovery(o.keys.accountID,signature,o);
 }
 const inputs=new Set(transactions.flatMap(selectedRawInputs));
 const reserved=await disputeInputReservations(o,ancestors);o.current();
 if(reserved.some(point=>inputs.has(`${point.txid}:${point.vout}`)))throw new Error("Bitcoin payment inputs are reserved by another saved operation.");
 await checkRetainedBitcoinInputs(o.keys.accountID,o.keys.recovery,p.feeAddress,transactions);o.current();
 const proposal={generation:details(p.trade).generation,ruling:rulingDigest(details(p.trade).ruling!),parent:peer,child:p.child,feeSats:p.feeSats,feeRate:p.feeRate,feeAddress:p.feeAddress,feeRoots:p.feeRoots,ancestors:p.ancestors};
 let trade=o.trade;
 if(!details(trade).bitcoin){
  o.onStage?.("Waiting for the coordinator’s signature…");
  trade=await o.commands.post(trade,"bitcoin",{bitcoin:proposal});
 }
 o.current();
 const authorization=verifyBitcoinAuthorization(trade);
 if(!authorization||authorization.child!==p.child||authorization.ruling!==proposal.ruling||authorization.feeSats!==p.feeSats||authorization.feeRate!==p.feeRate||authorization.feeAddress!==p.feeAddress||!sameRecoveryValue(authorization.ancestors,p.ancestors)||hex(financialPSBT(authorization.parent).unsignedTx)!==hex(financialPSBT(p.parent).unsignedTx))throw new Error("Bitcoin signing reply differs from the exact approved payment.");
 const parent=financialPSBT(authorization.parent);parent.finalize();
 const value:BitcoinDisputePackage={format:"arket.bitcoin-dispute.v1",trade:trade.id,generation:proposal.generation,ruling:proposal.ruling,parent:parent.hex,child:p.child,feeSats:p.feeSats,feeRate:p.feeRate,feeAddress:p.feeAddress,materials:p.materials,feeRoots:p.feeRoots,feeConsent:{actor:tradeIdentity(o.keys,trade.id).actor,signature:""}};
 value.feeConsent.signature=signTrade(bitcoinDisputeFeeBytes(value),o.keys,trade.id);
 o.onStage?.("Verifying and backing up the signed payout…");
 await checkpointBitcoinOutcome(o,trade,value);
 return {trade,value,id:recoveryDigest(value)};
}
export async function checkpointBitcoinOutcome(o:CheckpointSession,trade:Trade,value:BitcoinDisputePackage){
 await verifyBitcoinDispute(trade,value);o.current();
 const record=await queueRecovery(o.keys.accountID,o.keys.recovery,`bitcoin-outcome:${trade.id}:${recoveryDigest(value)}`,{kind:"bitcoin-outcome",package:value},false,o.current);
 await checkpointRecovery(o.keys.accountID,record,o);
 const context=await queueRecovery(o.keys.accountID,o.keys.recovery,`trade-context:${trade.id}`,{kind:"trade-context",trade:checkpointTrade(trade)},false,o.current);
 await checkpointRecovery(o.keys.accountID,context,o);
}
async function reviewedAncestors(keys:WalletKeys,p:BitcoinDisputePreparation){
 const {ancestors,feeAddress,standaloneRoots}=p;
 const fees=await feeRecords(keys.accountID,keys.recovery,feeAddress);
 const reviewedFees=new Map(fees.filter(f=>f.budget?.id===ancestors.budget.id).map(f=>[rawTx(f.child).id,f]));
 const groups:{parent:string;child?:string}[]=standaloneRoots.map(parent=>({parent}));
 for(const id of ancestors.children){
  const fee=reviewedFees.get(id);
  if(!fee)throw new Error("Bitcoin handoff requires the saved ancestor fee transactions.");
  const material=p.materials.find(item=>item.outpoint===fee.outpoint);
  if(!material||packageIDFor(material)!==fee.packageID||fee.feeRate!==p.feeRate||!sameRecoveryValue(fee.budget,ancestors.budget))
   throw new Error("The saved unilateral exit fees differ from this trade. Restore the original fee review.");
  groups.push({parent:fee.parent,child:fee.child});
  reviewedFees.delete(id);
 }
 if(reviewedFees.size)throw new Error("Restore the original fee review before continuing.");
 return groups;
}
function orderExitGroups(reviewed:{parent:string;child?:string}[],payout:{parent:string;child:string}){
 const groups=[...reviewed,payout];
 const transactions=groups.map(g=>g.child?[rawTx(g.parent),rawTx(g.child)]:[rawTx(g.parent)]);
 const ancestors=new Set(reviewed.map((_,i)=>transactions[i][0].id));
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
 return {ordered,allTransactions,ancestors};
}
export async function handoffBitcoinDispute(o:DisputeSession&{value:BitcoinDisputePackage;commands:ReturnType<typeof tradeCommands>}){
 const auth=verifyBitcoinAuthorization(o.trade);
 const retained=await retainedPreparation(o.keys,o.trade);o.current();
 if(!retained||retained.p.feeAddress!==auth.feeAddress||!sameRecoveryValue(retained.p.ancestors,auth.ancestors))
  throw new Error("Bitcoin handoff differs from the exact fee review.");
 const groups=await reviewedAncestors(o.keys,retained.p);
 await verifyBitcoinDispute(o.trade,o.value);
 const {ordered,allTransactions,ancestors}=orderExitGroups(groups,{parent:o.value.parent,child:o.value.child});
 const inputs=new Set(allTransactions.flatMap(selectedRawInputs));
 const blocked=await disputeInputReservations(o,ancestors);
 if(blocked.some(point=>inputs.has(`${point.txid}:${point.vout}`)))throw new Error("Bitcoin handoff inputs overlap another saved operation.");
 await checkRetainedBitcoinInputs(o.keys.accountID,o.keys.recovery,auth.feeAddress,allTransactions);o.current();
 const accepted=await o.commands.post(o.trade,"handoff_bitcoin",{bitcoinHandoff:{operation:auth.operation,groups:ordered}});
 if(!details(accepted).bitcoin?.handoff||verifyBitcoinAuthorization(accepted).operation!==auth.operation)throw new Error("Bitcoin handoff receipt is unavailable. Check the saved payment.");
 return accepted;
}
function selectedRawInputs(tx:Transaction){return Array.from({length:tx.inputsLength},(_,index)=>{const input=tx.getInput(index);return `${hex(input.txid!)}:${input.index}`;});}
