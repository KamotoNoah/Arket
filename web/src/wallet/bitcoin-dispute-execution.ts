import {verifyRuling} from "./dispute";
import {OnchainWallet,Transaction,type OnchainProvider,type IntentRepository} from "@arkade-os/sdk";
import {hex,unhex} from "../protocol";
import {verifyExitGraph,verifyBitcoinRoot} from "./exit";
import {queueRecovery,recoveryRecord,recoveryDigest,acknowledgeRecovery,sameRecoveryValue} from "./recovery-store";
import {decodeRecovery,type RecoveryHead} from "./recovery";
import type {RecoveryReplicas} from "./recovery";
import {bitcoinDisputeTemplate,bitcoinDisputeFeeBytes,verifyBitcoinDispute,verifyBitcoinAuthorization,type BitcoinDisputePackage} from "./bitcoin-dispute";
import {details,binding,participant,payoutExecutor,checkpointTrade,rulingDigest,rulingConsent,rulingUsesBitcoin,payouts} from "../trade/model";
import {tradeIdentity,escrowKey,signTrade,type WalletKeys} from "./keys";
import {SingleKey} from "@arkade-os/sdk";
import {psbtString, financialPSBT, selectedInputs} from "./psbt";
import type {tradeCommands} from "./trade-runtime";
import type {EscrowExitMaterial} from "./escrow-exit";
import type {Trade} from "../protocol";
import {localFinancialReservations, recipientAuthorizationOnly, type FinancialOperation} from "./financial";
import {reservedInputs} from "./input-exclusions";
import {preparationID, type BitcoinDisputePreparation, feeRecords, checkRetainedBitcoinInputs, previewExitFees} from "./bitcoin-recovery";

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
export type BitcoinDisputeReview={id:string;feeSats:number;ancestorFeeSats:number;totalFeeSats:number;feeRate:number;feeAddress:string;awards:{owner:string;sats:number}[]};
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
    feeRate:p.feeRate,maxFee:100000,feeBudget:{id:p.id,limit:100000},authority:async()=>o.current(),progress:()=>{}},p.materials.map(material=>({material}))).catch(error=>{
     const balance=error?.feeShortfall;
     if(!balance)throw error;
     const next=balance.pending>0?"Wait for the pending payment to confirm, then review fees again.":
      `For the next transaction, send a separate payment of at least ${balance.topUp} sats to ${o.feeWallet.address}. Review fees again after it confirms.`;
     throw new Error(`Bitcoin fee funding needs a separate confirmed output. Available: ${balance.confirmed} sats. Reserved by saved transactions: ${balance.reserved} sats. ${next}`);
    });
   o.current();p={...p,ancestors:{feeSats:quote.totalFee,children:quote.packages.map(item=>raw(item.child).id),budget:quote.budget}};
   await queueRecovery(o.keys.accountID,o.keys.recovery,`${saved.entity}:review`,{kind:"bitcoin-dispute-review",preparation:p.id,ancestors:p.ancestors,standaloneRoots:quote.standaloneRoots},false,o.current);o.current();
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
 const [,childHex]=await eligible.bumpAnchor(parent.hex,feeRate).catch(error=>{
  if(!(error instanceof Error)||error.message!=="Insufficient funds")throw error;
  throw new Error(`Bitcoin fee funding for the payout needs a confirmed, unreserved payment at ${o.feeWallet.address}. Review fees again after it confirms.`);
 });o.current();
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
export async function handoffBitcoinDispute(o:{keys:WalletKeys;trade:Trade;value:BitcoinDisputePackage;commands:ReturnType<typeof tradeCommands>;current:()=>void;intents:Pick<IntentRepository,"getLockedVtxoOutpoints">}){
 const auth=verifyBitcoinAuthorization(o.trade);
 const review=await recoveryRecord(o.keys.accountID,`bitcoin-preparation:${o.trade.id}:review`);
 if(!review||!auth.ancestors)throw new Error("Bitcoin fee review is missing.");
 const record=decodeRecovery(o.keys.recovery,review.event,review.parts);
 if(record.payload.kind!=="bitcoin-dispute-review"||!sameRecoveryValue(record.payload.ancestors,auth.ancestors)||!Array.isArray(record.payload.standaloneRoots))throw new Error("Bitcoin handoff differs from the exact fee review.");
 const fees=await feeRecords(o.keys.accountID,o.keys.recovery,auth.feeAddress);
 const reviewedFees=new Map(fees.filter(f=>f.budget?.id===auth.ancestors!.budget.id).map(f=>[raw(f.child).id,f]));
 const groups:{parent:string;child?:string}[]=record.payload.standaloneRoots.map((parent:string)=>({parent}));
 for(const id of auth.ancestors.children){
  const fee=reviewedFees.get(id);
  if(!fee)throw new Error("Bitcoin handoff requires the saved ancestor fee transactions.");
  groups.push({parent:fee.parent,child:fee.child});
 }
 await verifyBitcoinDispute(o.trade,o.value);
 groups.push({parent:o.value.parent,child:o.value.child});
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
 const inputs=new Set(allTransactions.flatMap(selectedRawInputs));
 const blocked=await disputeInputReservations(o);
 if(blocked.some(point=>inputs.has(`${point.txid}:${point.vout}`)))throw new Error("Bitcoin handoff inputs overlap another saved operation.");
 await checkRetainedBitcoinInputs(o.keys.accountID,o.keys.recovery,auth.feeAddress,allTransactions);o.current();
 const accepted=await o.commands.post(o.trade,"handoff_bitcoin",{bitcoinHandoff:{operation:auth.operation,groups:ordered}});
 if(!details(accepted).bitcoin?.handoff||verifyBitcoinAuthorization(accepted).operation!==auth.operation)throw new Error("Bitcoin handoff receipt is unavailable. Check the saved payment.");
 return accepted;
}
function selectedRawInputs(tx:Transaction){return Array.from({length:tx.inputsLength},(_,index)=>{const input=tx.getInput(index);return `${hex(input.txid!)}:${input.index}`;});}
