import {verifyRuling} from "./dispute";
import {OnchainWallet,Transaction,UnilateralExit,type OnchainProvider,type ExecutorEvent,type IntentRepository} from "@arkade-os/sdk";
import {hex,unhex} from "../protocol";
import {CHAIN} from "../deployment";
import {readExitPackage,verifyExitGraph,verifyBitcoinRoot} from "./exit";
import {queueRecovery,recoveryRecord,recoveryDigest,acknowledgeRecovery,sameRecoveryValue} from "./recovery-store";
import {decodeRecovery,type RecoveryHead} from "./recovery";
import type {RecoveryReplicas} from "./recovery";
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
import {preparationID, type BitcoinDisputePreparation, feeRecords, checkRetainedBitcoinInputs, checkBitcoinInputs, checkSponsorshipInputs, executeVerifiedExit, previewExitFees} from "./bitcoin-recovery";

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
// The canonical recovery record owns the exact payout and fee consent.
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
