import {EscrowReservations} from "./escrow-reservations";
import {checkSaleOutput,saleApprovalUntil,reserveSpentBy} from "./sale-reserve";
import {
  financialPSBT, psbtString,
  parseSubmit,
  matchCheckpoints,
  validateSubmissionResponse,
  verifySubmissionResponse,
  type PendingTx,
  type SubmissionSigners,
  type Submit,
} from "./psbt";
import {
  Transaction, combineTapscriptSigs,
  verifyTapscriptSignatures,
  P2A,
  Extension,
  deriveDescriptorLeafPubKey,
  walletContractScript,
  type OperatorProvider,
  type IndexerProvider,
} from "@arkade-os/sdk";
import { TradeValidationError, NETWORK, fromBase64, hex, toBase64, unhex, type Trade } from "../protocol";
import { recoveryDigest, decodeRecovery, recoveryBundle, financialEntity, terminalRecoveryRecord, type RecoveryHead, type RecoveryRecord } from "./recovery";
import {
  queueRecovery,
  recoveryRecord,
  saveDispatch,
  sameRecoveryValue,
  measured,
  localRecovery,recoveryRecordKeys,type SavedRecord,
} from "./recovery-store";
import {validStandingEnvelope,type StandingWindowEnvelope} from "./standing-window";
import {escrowOutput} from "./contracts";
import {timings} from "./timings";
import {ProviderConfirmationRequired} from "./types";
import {checkPaymentFields,verifyTradePayment,type TradePayment,type TradeMember,details,escrowLockHistory,fundingTarget,participant,payouts,rulingUsesBitcoin,type SignedTradeCommand} from "../trade/model";
import {knownSigner} from "../deployment";
import {escrowSigner,sameEscrowLocks} from "../trade/lifecycle";
import {sha256} from "@noble/hashes/sha2.js";
import {checkSharedSale,ownedLocator,type OwnedType} from "./sale-coin";
import {saleCoinContract} from "./offline-pairing-contract";
import {jointSigners,makerInputCount,validateJointFunding} from "./joint-funding";

export type SharedSale={signedArkTx:string;vout:0|1;descriptor:string};
export type FundingApproval = {
  member:TradeMember;snapshot:Trade;standing:StandingWindowEnvelope;retryTag?:string;
  // The offline grant binds the deposit and, for a seller, the sale output.
  offlinePairing?:{limitSats:string;joint?:boolean};
  joint?:{checkpoints:string[];change:number};
  // Private approval to prepare this listing's sale output after a top-up.
  deferSale?:true;
  // A previously observed wallet output, independent of the new deposit.
  sharedSale?:SharedSale;
};
export type EscrowFunding = FundingApproval & {
  destination:string;
  // One signer per script. The signed inputs and outputs supply all outpoints.
  contracts:Record<string,{type:OwnedType;descriptor:string;params:Record<string,string>}>;
  // Wallet.send may park its one change output below the dust limit.
  // The SDK recovers this OP_RETURN value. It has no exit package.
  subdust?:{vout:number;script:string;value:number};
};

type Finalize = { arkTxid: string; finalCheckpointTxs: string[] };
// Keep the operator response and the exact signed checkpoints together.
// Re-signing after a restart would change the bytes sent to the coordinator.
export function finalRecord(request:Finalize,response:PendingTx){
  return {stage:"finalize",request,response,protocol:"arket.market.v1"} as const;
}
function checkFinalization(parsed:ReturnType<typeof parseSubmit>,{request,response}:ReturnType<typeof finalRecord>){
  if(request.arkTxid!==parsed.tx.id)throw new Error("Financial finalization has a different transaction ID.");
  matchCheckpoints(parsed,request.finalCheckpointTxs);
  return validateSubmissionResponse(parsed,response);
}
// Match the SDK's one-shot decision by checkpoint txid, leaf, key and exact
// signature. An operator-only response still requires explicit finalization.
function includesFundingSignatures(pairs:ReturnType<typeof matchCheckpoints>,joint:boolean){
  return pairs.every(({local,server})=>{
    const sent=local.getInput(0).tapScriptSig;
    const received=server.getInput(0).tapScriptSig;
    if(joint&&!sent?.length)return received?.length===2;
    return sent?.length&&sent.every(([key,sig])=>received?.some(([other,value])=>
      hex(key.pubKey)===hex(other.pubKey)&&hex(key.leafHash)===hex(other.leafHash)&&hex(sig)===hex(value)));
  });
}
// Phrase/HD restore cannot reproduce unsent consent or its signature bytes.
export type SubmitRecord = { stage:"submit"; protocol:"arket.market.v1"; request:Submit } & (
  | { funding:EscrowFunding; payment?:never }
  | { payment:TradePayment; funding?:never }
);
export function approvedFundingTarget({snapshot,member,joint}:FundingApproval){
  const target=fundingTarget(snapshot,member.actor);
  return joint?{...target,vout:1}:target;
}
export function contributionLocks(id:string,submit:SubmitRecord){
  const {funding}=submit;
  if(!funding)throw new TradeValidationError("The saved transaction is missing its trade contribution.");
  const tx=financialPSBT(submit.request.signedArkTx);
  if(tx.id!==id)throw new TradeValidationError("The saved transaction differs from the approved contribution.");
  const {binding,value,vout}=approvedFundingTarget(funding);
  return [{role:binding.role,txid:id,vout,value,script:hex(tx.getOutput(vout).script!)}];
}
export type FinancialRecord =
  | SubmitRecord
  | ReturnType<typeof finalRecord>
  // Noncritical receipt: phrase recovery skips completed work even without an
  // operator read for each historical operation. This never blocks an effect.
  | { stage: "observed"; arkTxid: string; tradeID?:string; saleUntil?:number; spentSale?:string }
  | { stage: "sale-retired"; arkTxid:string }
  | { stage: "admission-refused"; arkTxid:string; submitDigest:string; pairingConsent?:string }
  | { stage: "superseded"; replacement:string };
export class FundingAdmissionRefused extends Error {
  retired=false;
  constructor(cause:Error,readonly current:()=>void){super(cause.message,{cause});}
}
export type FinancialObserver = (request:Submit,response:PendingTx,saved?:SubmitRecord,retain?:()=>Promise<void>)=>Promise<boolean>;
type FundingIndex = {reader:Pick<IndexerProvider,"getVirtualTxs">;active:string};

// A response already signed before a provider change must be verified with
// the key committed by the exact saved operation, never a key from the reply.
export function recordedOperator(saved:SubmitRecord|undefined,active:string){
  if(!saved)return active;
  const trade=saved.funding??saved.payment;
  const signer=escrowSigner(details(trade.snapshot));
  if(!knownSigner(signer,active))throw new Error("Financial operation has an unknown provider key.");
  return signer;
}
export function recordedSigners(saved:SubmitRecord|undefined,active:string):SubmissionSigners{
  const operator=recordedOperator(saved,active);
  if(!saved?.funding?.joint)return operator;
  const signers=jointSigners(details(saved.funding.snapshot));
  if(signers.operator!==operator)throw new TradeValidationError("The maker deposit belongs to another Ark operator.");
  return signers;
}
const entityFor = (id: string, stage: string) => `financial:${id}:${stage}`;
// SDK extension data distinguishes a freshly approved review when the same
// spend inputs and payouts would otherwise reproduce a retired transaction ID.
export function fundingRetryPacket({snapshot,retryTag}:FundingApproval){
  if(!retryTag)return;
  const action=snapshot.state==="draft"?"publish":"take";
  return {type:255,payload:sha256(new TextEncoder().encode("arket."+action+"-retry.v1:"+retryTag))};
}

// A fresh, bounded Ark read of the exact outputs. Absence is inconclusive: an
// accepted submission can be pending or the indexer can lag. No Bitcoin reads,
// account scan, timeout-based resubmission or claim about current spendability.
export async function finalizationObserved(
  indexer: Pick<IndexerProvider, "getVtxos">,
  request: Submit,
  response: PendingTx,
  operator: SubmissionSigners,
  retain?:()=>Promise<void>,
) {
  const parsed=parseSubmit(request),{tx}=parsed;
  verifySubmissionResponse(parsed,response,operator);
  if(retain)await retain();
  const outputs = Array.from({ length: tx.outputsLength }, (_, vout) => ({
    vout, output: tx.getOutput(vout),
  })).filter(({ output }) => {
    const script = output.script && hex(output.script);
    if (script === hex(P2A.script) && output.amount === P2A.amount) return false;
    // OP_RETURN anchors and sub-dust parked change can never become vtxos;
    // their value stays bound by the exact request validation, not by this read.
    if (script?.startsWith("6a")) return false;
    if (!script || !/^5120[0-9a-f]{64}$/.test(script))
      throw new TradeValidationError("Unsupported financial output script.");
    return true;
  });
  if (!outputs.length) throw new Error("Financial transaction has no Ark outputs.");
  const { vtxos, page } = await indexer.getVtxos({
    outpoints: outputs.map(({ vout }) => ({ txid: tx.id, vout })),
  });
  if (page && page.current < page.total)
    throw new Error("Financial observation was paginated unexpectedly.");
  const seen = new Set<number>();
  for (const coin of vtxos) {
    const expected = outputs.find(({ vout }) => coin.txid === tx.id && coin.vout === vout);
    if (!expected || seen.has(coin.vout) || !Number.isSafeInteger(coin.value) ||
      BigInt(coin.value) !== expected.output.amount || coin.script !== hex(expected.output.script!))
      throw new TradeValidationError("Ark observation differs from the exact authorized outputs.");
    seen.add(coin.vout);
  }
  return seen.size === outputs.length;
}

function checkFundingFields(funding:EscrowFunding){
  if(!validStandingEnvelope(funding.standing))throw new Error("Financial funding requires the signed standing authorization.");
  if(!funding.contracts||typeof funding.contracts!=="object"||Array.isArray(funding.contracts)||
    funding.subdust!==undefined&&(!funding.subdust||typeof funding.subdust!=="object"||Array.isArray(funding.subdust))||
    Object.keys(funding).some(key=>!["destination","contracts","subdust","snapshot","member","standing","retryTag","offlinePairing","deferSale","sharedSale","joint"].includes(key)))
    throw new Error("Financial funding requires exact wallet contracts and change.");
}

export function validateFunding(request: Submit, funding: EscrowFunding) {
  const {tx,inputs}=parseSubmit(request,!!funding.joint);
  if(!funding.destination||!funding.member||!funding.snapshot)throw new TradeValidationError("Escrow funding requires a signed publication or take.");
  checkFundingFields(funding);
  const {snapshot,member}=funding;
  const target=approvedFundingTarget(funding);
  if(member.id!==snapshot.id||member.generation!==target.binding.generation)
    throw new TradeValidationError("Escrow funding differs from the signed publication or take.");
  const script=escrowOutput({...target,txid:tx.id}),output=tx.getOutput(target.vout);
  if(!output?.script||hex(output.script)!==script||output.amount!==BigInt(target.value))
    throw new TradeValidationError("Escrow funding output, trade or generation differs from the exact terms.");
  checkSaleOutput(funding,tx);
  const {contracts,subdust}=funding;
  if(funding.sharedSale!==undefined){
    const {parent}=checkSharedSale(snapshot,funding.sharedSale);
    if(parent.id===tx.id||inputs.some(p=>p.txid===parent.id&&p.vout===funding.sharedSale!.vout))
      throw new TradeValidationError("The sale funds must remain separate from the new deposit.");
  }
  const sale=!funding.deferSale&&!funding.sharedSale&&snapshot.state==="draft"&&snapshot.maker_role==="seller"&&details(snapshot).offlinePairing;
  if(sale){
    const value=tx.getOutput(1),expected=hex(saleCoinContract(snapshot,member).pkScript);
    if(!value.script||hex(value.script)!==expected||contracts[expected]?.type!=="arkade"||
      contracts[expected].descriptor!==member.descriptor)
      throw new TradeValidationError("The automatic sale differs from the approved offer.");
  }
  if(funding.joint!==undefined)validateJointFunding({tx,inputs},funding,target);
  const makers=makerInputCount(funding);
  const scripts=new Set((makers?inputs.slice(makers):inputs).map(input=>input.script));
  for(const script of scripts)if(!Object.hasOwn(contracts,script))
    throw new Error("Financial funding input locators differ from exact inputs.");
  if(subdust&&(!Number.isInteger(subdust.vout)||subdust.vout<1||subdust.vout>=tx.outputsLength||
    typeof subdust.script!=="string"||!/^6a20[0-9a-f]{64}$/.test(subdust.script)||
    !Number.isSafeInteger(subdust.value)||subdust.value<1||subdust.value>=330))
    throw new Error("Financial funding change binding differs.");
  const retry=fundingRetryPacket(funding);
  const retryScript=retry?hex(Extension.create([{type:()=>retry.type,serialize:()=>retry.payload}]).txOut().script):undefined;
  let extensionSeen=false;
  // The joint template already checked the exact change, emulator packet
  // and anchor. Only spendable change needs a wallet locator.
  const end=funding.joint?tx.outputsLength-2:tx.outputsLength;
  // A seller maker also receives the exact change verified by validateJointFunding.
  for(let i=makers?makers+1:target.vout+1;i<end;i++){
    const out=tx.getOutput(i),script=hex(out.script!);
    if(subdust?.vout===i){
      if(script!==subdust.script||out.amount!==BigInt(subdust.value))throw new Error("Financial funding subdust change differs.");
      continue;
    }
    if(out.amount===0n&&script===hex(P2A.script))continue;
    if(out.amount===0n&&script===retryScript&&!extensionSeen){extensionSeen=true;continue;}
    if(!Object.hasOwn(contracts,script)||contracts[script].type==="arkade"&&(!sale||i!==1))
      throw new Error("Financial funding has an unbound output.");
    scripts.add(script);
  }
  for(const [script,contract] of Object.entries(contracts)){
    const {sale:program,owner}=ownedLocator(contract),derived=program??walletContractScript(contract);
    if(!scripts.has(script)||!derived||hex(derived.pkScript)!==script||typeof contract.descriptor!=="string"||
      hex(deriveDescriptorLeafPubKey(contract.descriptor))!==owner)
      throw new Error("Financial funding HD locators differ from exact wallet scripts.");
  }
  if(inputs.reduce((sum,input)=>sum+input.value,0n)!==Array.from({length:tx.outputsLength},(_,i)=>tx.getOutput(i).amount??0n).reduce((a,b)=>a+b,0n))
    throw new Error("Financial funding must conserve all funds.");
  return {tx,target};
}

// The SDK has no public resume-exact-saved-PSBT API: finalizePendingTxs scans
// account inputs and may re-sign an existing final phase. This small adapter
// retains saved requests and uses only public matching, verification and signing.
export async function resumeFinancial({owner:journal,id,value:submit}:LoadedPhase,
  provider: ReturnType<typeof journaledOffchainProvider>,operator:string,
  signFunding:(tx:Transaction,descriptor:string)=>Promise<Transaction>) {
  if(journal.operations.get(id)?.status==="superseded")throw new Error("Financial approval was superseded by an observed settlement.");
  if(journal.operations.get(id)?.status==="refused"||!journal.operations.has(id)&&await journal.saved(id,"admission-refused"))
    throw new Error("Financial operation was refused.");
  const parsed=submit?.stage==="submit"?parseSubmit(submit.request):undefined;
  if(submit?.stage!=="submit"||parsed?.tx.id!==id)
    throw new TradeValidationError("Recover the exact submission before resuming.");
  if(submit.payment?.purpose==="recipient-approval")
    throw new TradeValidationError("A recipient approval can only observe its settlement.");
  const final=await journal.saved(id,"finalize");
  if(final?.stage==="finalize") {
    await provider.finalizeTx(id,final.request.finalCheckpointTxs);
    return;
  }
  // Only an ordinary seller release can check the operator's reply while
  // the exact receipt commits. A restore or a different reply verifies anew.
  const verify=(reply:PendingTx)=>verifySubmissionResponse(parsed,reply,recordedSigners(submit,operator));
  const payment=submit.payment,snapshot=payment?.snapshot;
  const release=payment&&snapshot?.state==="releasing"&&!payment.takeFunding&&
    payment.member.actor===(snapshot.maker_role==="seller"?snapshot.maker:snapshot.taker)&&details(snapshot);
  let checked:{reply:PendingTx;value:ReturnType<typeof verify>}|undefined;
  const response=await provider.submitTx(submit.request.signedArkTx,submit.request.checkpointTxs,
    release&&release.makerBondPaired&&!release.outcome&&!release.renewedRelease&&!release.dispute&&!release.readinessProof&&!release.renewalHistory?.length
      ?reply=>{checked={reply,value:verify(reply)};}:undefined);
  if(submit.funding&&journal.operations.get(id)?.status==="observed")return;
  if(submit.funding?.joint)throw new ProviderConfirmationRequired();
  const {pairs}=checked?.reply===response?checked.value:verify(response);
  let checkpoints:string[];
  if(submit.funding){
    const {contracts}=submit.funding;
    const descriptors=new Map(parsed.inputs.map(({checkpoint,script})=>[checkpoint.id,contracts[script].descriptor]));
    checkpoints=await Promise.all(pairs.map(async ({server,local})=>
      psbtString(await signFunding(server,descriptors.get(local.id)!))));
  }else checkpoints=paymentCheckpoints(submit.payment,pairs);
  await provider.finalizeTx(id,checkpoints);
}

// Operators may reorder checkpoints or normalize PSBT metadata. Merge only
// retained participant signatures into the matching signed checkpoint.
function paymentCheckpoints(payment:TradePayment,pairs:ReturnType<typeof matchCheckpoints>){
  const shares=new Map(payment.checkpointTxs.map(financialPSBT).map(tx=>[tx.id,tx]));
  return pairs.map(({server,local})=>{
    const signed=shares.get(local.id);
    if(!signed)throw new Error("Financial trade exact checkpoint shares are missing.");
    return psbtString(combineTapscriptSigs(signed,server));
  });
}

// Each input carries two default-sighash signatures, Ark then checkpoint.
// Only the local approval supplies the transactions and signed leaf hashes.
// finalizationObserved verifies every signature before checking the outputs.
function pairingReceipt(parsed:ReturnType<typeof parseSubmit>,payment:TradePayment,operator:string,proof:string):PendingTx{
  const size=parsed.inputs.length*128;
  const invalid=()=>new TradeValidationError("The paired deposit’s Ark signatures are invalid.");
  if(typeof proof!=="string"||proof.length!==4*Math.ceil(size/3))throw invalid();
  let bytes:Uint8Array;
  try{bytes=fromBase64(proof);}catch{throw invalid();}
  if(bytes.length!==size||toBase64(bytes)!==proof)throw invalid();
  const pubKey=unhex(operator),ark=parsed.tx.clone();
  function attach(tx:Transaction,index:number,offset:number,approved:Transaction){
    const leafHash=approved.getInput(index).tapScriptSig?.[0]?.[0].leafHash;
    if(!leafHash)throw invalid();
    tx.updateInput(index,{tapScriptSig:[[{pubKey,leafHash},bytes.subarray(offset,offset+64)]]},true);
  }
  const signedCheckpointTxs=parsed.inputs.map(({checkpoint},i)=>{
    const approved=financialPSBT(payment.checkpointTxs[i]),copy=checkpoint.clone();
    if(approved.id!==copy.id)throw invalid();
    attach(ark,i,i*128,parsed.tx);
    attach(copy,0,i*128+64,approved);
    return psbtString(copy);
  });
  return {arkTxid:parsed.tx.id,finalArkTx:psbtString(ark),signedCheckpointTxs};
}

// Ark can retain signed transactions after losing a reply or dropping a
// finalized pairing from the pending set. Import only operator signatures
// onto the saved PSBTs. The indexer cannot supply new prevouts or leaves.
export async function indexedSubmission(indexer:Pick<IndexerProvider,"getVirtualTxs">,parsed:ReturnType<typeof parseSubmit>,operator:SubmissionSigners,current:()=>void):Promise<PendingTx>{
  const originals=[parsed.tx,...parsed.inputs.map(input=>input.checkpoint)];
  const signed:string[]=[];
  for(let i=0;i<originals.length;i+=100){
    current();
    const batch=originals.slice(i,i+100);
    const {txs,page}=await indexer.getVirtualTxs(batch.map(tx=>tx.id),{pageIndex:0,pageSize:100});
    current();
    if(txs.length!==batch.length||page&&page.current<page.total)throw new ProviderConfirmationRequired();
    const replies=new Map(txs.map(financialPSBT).map(tx=>[tx.id,tx]));
    for(const [position,original] of batch.entries()){
      const remote=replies.get(original.id),tx=original.clone();
      if(!remote)throw new TradeValidationError("Ark returned a different transaction.");
      for(let j=0;j<tx.inputsLength;j++){
        const keys=typeof operator==="string"?[operator]:
          (original===parsed.tx?j:i+position-1)<operator.makerInputs?operator.maker:[operator.operator];
        const shares=remote.getInput(j).tapScriptSig?.filter(([key])=>keys.includes(hex(key.pubKey)));
        if(shares?.length!==keys.length)throw new TradeValidationError("The transaction is missing the Ark signature.");
        tx.updateInput(j,{tapScriptSig:shares},true);
      }
      signed.push(psbtString(tx));
    }
  }
  return {arkTxid:parsed.tx.id,finalArkTx:signed[0],signedCheckpointTxs:signed.slice(1)};
}

// Local reads and archive imports accept the same trade phases. Input
// reservations survive changes in policy, which is rechecked before dispatch.
function checkTradePhase(value:FinancialRecord){
  if(value.stage!=="submit"&&value.stage!=="finalize")return;
  if(value.protocol!=="arket.market.v1")throw new TradeValidationError("Invalid financial trade protocol.");
  if(value.stage==="finalize")return;
  if((value.funding!==undefined)===(value.payment!==undefined))
    throw new Error("Financial submission requires exactly one trade approval.");
  const trade=value.funding??value.payment;
  if(!trade?.member||!trade.snapshot)throw new Error("Financial submission requires the original trade terms.");
  if(value.payment)checkPaymentFields(value.payment);
  else checkFundingFields(value.funding);
}

// Immutable phase records contain the essentials needed before each effect.
// Local transport evidence is separate from the replica acknowledgement flag.
function terminalStage(stages:Map<string, FinancialRecord>){
  if(stages.has("observed"))return "observed";
  if(stages.has("superseded"))return "superseded";
  if(stages.has("admission-refused"))return "admission-refused";
}
export function financialOperations(heads: Map<string, RecoveryHead & {pending?:SavedRecord["pending"]}>) {
  const operations = new Map<string, Map<string, FinancialRecord>>();
  for (const [entity, { record }] of heads) {
    if (!entity.startsWith("financial:")) continue;
    const match = financialEntity.exec(entity);
    const value = record.payload as FinancialRecord;
    if (!match || record.entity!==entity || record.revision !== 1 || record.parent !== null || value.stage !== match[2])
      throw new TradeValidationError("Invalid financial recovery record.");
    checkTradePhase(value);
    const stages = operations.get(match[1]) ?? new Map<string, FinancialRecord>();
    stages.set(value.stage, value);
    operations.set(match[1], stages);
  }
  const result=[...operations].map(([id, stages]) => financialOperation(id, stages));
  for(const operation of result){
    const terminal=terminalStage(operation.stages);
    if(terminal)operation.backupPending=heads.get(entityFor(operation.id,terminal))?.pending===1;
    const end=operation.stages.get("superseded");
    if(end?.stage==="superseded"&&!supersedesApproval(operation,result.find(op=>op.id===end.replacement)))
      throw new Error("Financial supersession needs the exact observed cooperative refund, renewed payout or ruling.");
  }return result;
}

// Unlock needs reservations, not historical exit graphs or chat/swap records.
// An authenticated terminal receipt is the owner's saved observation, not new
// dispatch authority. Explicit restore/dispatch still performs full validation.
export async function localFinancialReservations(account:string,key:Uint8Array){
  const entities=await recoveryRecordKeys(account,"financial:");
  const known=new Set(entities);
  const terminals=await localRecovery(account,entities.filter(entity=>/:(observed|sale-retired)$/.test(entity)));
  const completed=new Set<string>(),observedTrades=new Map<string,string>();
  const sales=new Set<string>(),spent=new Set<string>();
  for(const saved of terminals){
    const record=decodeRecovery(key,saved.event,saved.parts);
    if(record.entity!==saved.entity||!terminalRecoveryRecord(record))throw new Error("Financial terminal receipt is invalid.");
    const id=saved.entity.split(":")[1];
    if(record.payload.stage==="sale-retired"){spent.add(id);continue;}
    if(known.has(`financial:${id}:superseded`)||known.has(`financial:${id}:admission-refused`))throw new Error("Financial approval has conflicting terminal receipts.");
    if(record.payload.stage==="observed"&&typeof record.payload.tradeID==="string")observedTrades.set(id,record.payload.tradeID);
    if(typeof record.payload.saleUntil==="number"&&record.payload.saleUntil*1000>Date.now())sales.add(id);
    if(typeof record.payload.spentSale==="string")spent.add(record.payload.spentSale);
    if(!known.has(`financial:${id}:submit`))
      throw new Error("Financial terminal receipt is missing its original operation.");
    completed.add(id);
  }
  for(const id of sales)if(!spent.has(id))completed.delete(id);
  const records=await localRecovery(account,entities.filter(entity=>!completed.has(entity.split(":")[1])));
  const heads=new Map(records.map(saved=>[saved.entity,{...saved,record:decodeRecovery(key,saved.event,saved.parts)}]));
  // An observation may commit immediately before a crash, leaving no
  // supersession yet. Its encrypted trade ID only locates candidate receipts.
  // Reconciliation still verifies the full settlement and approval below.
  const dependencies=new Set<string>(),pendingTrades=new Set<string>();
  for(const {record} of heads.values()){
    const value=record.payload as FinancialRecord;
    if(value.stage==="superseded")dependencies.add(value.replacement);
    if(value.stage==="submit"&&value.payment?.purpose==="recipient-approval"){
      const id=record.entity.split(":")[1];
      if(!known.has(`financial:${id}:superseded`)&&!known.has(`financial:${id}:finalize`))pendingTrades.add(value.payment.member.id);
    }
  }
  for(const [id,trade] of observedTrades)if(pendingTrades.has(trade))dependencies.add(id);
  if(dependencies.size)for(const saved of await localRecovery(account,entities.filter(entity=>dependencies.has(entity.split(":")[1]))))
    heads.set(saved.entity,{...saved,record:decodeRecovery(key,saved.event,saved.parts)});
  return financialOperations(heads);
}

// Preserve the original approval. Only an observed settlement of the exact
// contributions (including a signed chain of renewals) can retire it.
function supersedesApproval(approval:FinancialOperation,replacement:FinancialOperation|undefined){
  const old=approval.stages.get("submit"),next=replacement?.stages.get("submit");
  if(old?.stage!=="submit"||next?.stage!=="submit"||!old.payment||!next.payment||
    approval.stages.has("finalize")||approval.stages.has("observed")||!replacement?.stages.has("observed"))return false;
  const a=old.payment,b=next.payment,d=details(a.snapshot),settled=details(b.snapshot);
  const renewed=settled.readinessProof||d.readinessProof||settled.renewalHistory?.length;
  const dispute=settled.outcome==="dispute",early=settled.outcome==="early_refund";
  if(early||dispute||settled.outcome==="refund"||settled.renewedRelease||renewed&&settled.outcome===undefined){
    const final=replacement.stages.get("finalize");
    const executor=dispute||early?settled.executor:"seller";
    if(final?.stage!=="finalize"||
      !executor||a.purpose!=="recipient-approval"||a.takeFunding||b.takeFunding||
      b.purpose!==(executor==="buyer"?undefined:"recipient-approval")||
      d.outcome!==undefined||d.renewedRelease||!d.makerBondPaired||!settled.makerBondPaired||
      !settled.readinessProof&&(settled.outcome===undefined||renewed)||
      settled.renewedRelease&&settled.outcome!==undefined||
      a.member.id!==b.member.id||a.member.actor!==b.member.actor||d.generation!==settled.generation||
      a.snapshot.id!==a.member.id||b.snapshot.id!==b.member.id||a.member.generation!==d.generation||b.member.generation!==d.generation||
      d.operator!==settled.operator||d.arbiter!==settled.arbiter)return false;
    try{
      if(dispute&&(settled.bitcoin||rulingUsesBitcoin(b.snapshot,settled)))return false;
      const buyer=participant(b.snapshot,"buyer",settled);
      if(a.member.actor!==buyer.actor||participant(a.snapshot,"buyer",d).actor!==buyer.actor||
        [a.member,b.member].some(m=>m.address!==buyer.address||m.coordinator.authority!==settled.arbiter||m.coordinator.network!==NETWORK))return false;
      // A buyer may have approved an intermediate set too. A refund or a
      // concurrent release can consume the most recently approved set itself.
      if(early){
        // An independent return spends a subset of the secured contributions.
        // Its signed cancellation must cover the full pre-readiness set.
        if(renewed||!settled.locks.length||!settled.locks.every(lock=>d.locks.some(old=>recoveryDigest(old)===recoveryDigest(lock)))||
          recoveryDigest({locks:JSON.parse(settled.earlyCancellation!.consent.command.payload).locks})!==recoveryDigest({locks:d.locks}))return false;
      }else if(!escrowLockHistory(b.snapshot,settled).some(locks=>sameEscrowLocks(d.locks,locks)))return false;
      verifyTradePayment(old.request,old.payment);
      // Also verifies the signed ruling and its selection, both refund
      // consents, or the payment report and seller release as applicable.
      verifyTradePayment(next.request,next.payment);
      const paidOutputs=payouts(b.snapshot,settled);
      if(!(early&&executor==="buyer")&&!paidOutputs.some(out=>out.owner==="buyer"))return false;
      if(!settled.outcome&&!sameRecoveryValue(payouts(a.snapshot,d),paidOutputs))return false;
      const original=financialPSBT(old.request.signedArkTx),paid=financialPSBT(final.response.finalArkTx);
      const signers=[participant(b.snapshot,executor,settled).key,early||dispute||settled.renewedRelease?settled.arbiter:buyer.key,escrowSigner(settled)];
      for(let i=0;i<original.inputsLength;i++)verifyTapscriptSignatures(original,i,[buyer.key]);
      for(let i=0;i<paid.inputsLength;i++)verifyTapscriptSignatures(paid,i,signers);
      for(const cp of final.request.finalCheckpointTxs)verifyTapscriptSignatures(financialPSBT(cp),0,signers);
      return true;
    }catch{return false;}
  }
  return false;
}

function financialOperation(id: string, stages: Map<string, FinancialRecord>,verified?:{submitDigest?:string;finalizeDigest?:string;exitTargets:{txid:string;vout:number}[]}) {
  const started=performance.now();try{
  const submit = stages.get("submit");
  if (submit?.stage !== "submit")
    throw new Error("Financial recovery is missing its exact submission.");
  const submitDigest=recoveryDigest(submit),sameSubmit=verified?.submitDigest===submitDigest;
  // These are local validation receipts, never recovery data or dispatch
  // authority. Adding a completion/phase must not re-verify immutable consent
  // and exact checkpoints. Hash the complete contents, not just transaction IDs;
  // phrase restore has no receipt and performs full validation.
  const parsed=sameSubmit?undefined:parseSubmit(submit.request),tx=parsed?.tx;
  if(tx&&tx.id!==id)throw new Error("Financial recovery is missing its exact submission.");
  const finalize = stages.get("finalize");
  const finalizeDigest=finalize&&recoveryDigest(finalize);
  if (finalize?.stage === "finalize" && !(sameSubmit&&verified?.finalizeDigest===finalizeDigest)) {
    checkTradePhase(finalize);
    checkFinalization(parsed??parseSubmit(submit.request),finalize);
  }
  const observed = stages.get("observed");
  const refusal=stages.get("admission-refused");
  if(refusal?.stage==="admission-refused"){
    if(refusal.arkTxid!==id||refusal.submitDigest!==submitDigest||stages.size!==2)
      throw new Error("Financial refusal differs from the exact unresolved submission.");
    if(refusal.pairingConsent!==undefined){
      const snapshot=submit.payment?.snapshot,d=snapshot&&details(snapshot);
      if(!submit.payment||submit.payment.takeFunding||snapshot?.maker_role!=="seller"||
        d?.outcome!=="pairing"||d.makerBondPaired||!d.pairingConsent||recoveryDigest(d.pairingConsent)!==refusal.pairingConsent)
        throw new TradeValidationError("Seller pairing refusal differs from the signed approval.");
      verifyTradePayment(submit.request,submit.payment);
    }else if(!submit.funding)throw new TradeValidationError("Funding refusal has no exact unsubmitted trade contribution.");
    else if(submit.funding.joint&&!sameSubmit)validateFunding(submit.request,submit.funding);
  }
  if (observed?.stage === "observed" && (!finalize || observed.arkTxid !== id))
    throw new Error("Financial observation has no exact finalization.");
  const retired=stages.get("sale-retired"),saleUntil=submit.funding?.offlinePairing?undefined:saleApprovalUntil(submit.funding);
  if(retired&&(retired.stage!=="sale-retired"||retired.arkTxid!==id||!saleUntil))
    throw new TradeValidationError("Sale reserve retirement needs its exact publication.");
  return {
    id, stages, backupPending: false,submitDigest,finalizeDigest,
    saleUntil:retired?undefined:saleUntil,
    exitTargets: refusal?[]:tx?Array.from({length:tx.outputsLength},(_,vout)=>({txid:id,vout})):verified!.exitTargets,
    status: refusal?("refused" as const):stages.has("superseded")?("superseded" as const):observed ? ("observed" as const) : ("uncertain" as const),
  };
  }finally{timings.journalValidationMs+=performance.now()-started;}
}

export type FinancialOperation = ReturnType<typeof financialOperation>;

// This immutable purpose is written ONLY by the recipient's consent path. It
// retains the signatures and cannot submit or finalize through this wallet.
// Replica acknowledgement and local dispatch flags cannot establish consent.
export function recipientAuthorizationOnly(operation:FinancialOperation){
  const submit=operation.stages.get("submit");
  return submit?.stage==="submit"&&submit.payment?.purpose==="recipient-approval"&&!operation.stages.has("finalize");
}

type LoadedPhase={owner:FinancialJournal;id:string;stage:FinancialRecord["stage"];record:SavedRecord|undefined;decoded?:RecoveryRecord;value?:FinancialRecord};

export class FinancialJournal {
  private history?:Promise<void>;
  loadHistory(current:()=>boolean){
    return this.history??=(async()=>{
      const records=await localRecovery(this.accountID,"financial:");
      if(!current())throw new TradeValidationError("Wallet session changed.");
      const operations=financialOperations(new Map(records.map(saved=>[saved.entity,{...saved,record:decodeRecovery(this.key,saved.event,saved.parts)}])));
      if(!current())throw new TradeValidationError("Wallet session changed.");
      for(const operation of operations)if(!this.operations.has(operation.id))this.operations.set(operation.id,operation);
    })().catch(error=>{this.history=undefined;throw error;});
  }
  readonly operations = new Map<string, FinancialOperation>();
  private reconciliation?: Promise<void>;
  private reconciliationRequested = false;
  private queue: Promise<unknown> = Promise.resolve();
  private observations = new Map<string, Promise<boolean>>();
  private activeSubmit?:{id:string;recheck?:()=>Promise<boolean>};
  private finalizeEpoch=0;
  private finalizeDispatch?:{id:string;check:()=>void};
  constructor(
    private readonly accountID: string,
    private readonly key: Uint8Array,
    recovered: FinancialOperation[] = [],
    private readonly changed: () => void = () => {},
    readonly reservations=new EscrowReservations(accountID,key),
    private readonly fundingIndex?:()=>FundingIndex,
  ) {
    for (const operation of recovered) this.operations.set(operation.id, operation);
  }
  run<T>(action: () => Promise<T>): Promise<T> {
    const queued=performance.now();
    const result = this.queue.then(()=>{timings.financialQueueMs+=performance.now()-queued;return action();});
    this.queue = result.catch(() => {});
    return result;
  }
  // A match can arrive before the wallet gets its submit reply. Only the
  // current dispatch owns that lookup until it settles. Later index hints
  // can reconcile an interrupted submit without reopening the wallet.
  runSubmit(request:Submit,action:(parsed:ReturnType<typeof parseSubmit>,id:string)=>Promise<PendingTx>){
    return this.run(async()=>{
      const parsed=parseSubmit(request),id=parsed.tx.id;
      this.activeSubmit={id};
      try{return await action(parsed,id);}
      finally{
        const {recheck}=this.activeSubmit;
        this.activeSubmit=undefined;
        if(recheck&&this.operations.get(id)?.status==="uncertain")
          void recheck().catch(()=>{ /* Leave it pending for the next observation. */ });
      }
    });
  }
  async phase(id:string,stage:FinancialRecord["stage"]):Promise<LoadedPhase>{
    const record=await recoveryRecord(this.accountID,entityFor(id,stage));
    if(!record)return {owner:this,id,stage,record:undefined};
    const decoded=decodeRecovery(this.key,record.event,record.parts),value=decoded.payload as FinancialRecord;
    if(decoded.entity!==entityFor(id,stage)||decoded.revision!==1||decoded.parent!==null||value.stage!==stage||record.digest!==undefined&&record.digest!==recoveryDigest(value))
      throw new TradeValidationError("Invalid financial recovery record.");
    checkTradePhase(value);
    return {owner:this,id,stage,record,decoded,value};
  }
  async saved(id:string,stage:FinancialRecord["stage"]){return (await this.phase(id,stage)).value;}
  private checkPhase(phase:LoadedPhase,id:string,stage:FinancialRecord["stage"]){
    if(phase.owner!==this||phase.id!==id||phase.stage!==stage)throw new Error("Financial recovery phase belongs to another operation or session.");
  }
  // Funding consent is saved before submit; phrase/SDK discovery cannot recover
  // trade/generation terms. The caller checks its generation key and operator.
  private verifiedFunding?:string;
  async prepareFunding(request: Submit, funding: EscrowFunding) {
    const id=validateFunding(request,funding).tx.id;
    this.verifiedFunding=recoveryDigest({id,request,funding});
    return this.prepare(id,{stage:"submit",protocol:"arket.market.v1",request,funding});
  }
  // Submit and finalize reopen the exact journal record. Reuse only immutable
  // PSBT and script checks. Rebuild the binding for the live ownership checks.
  fundingBinding(id:string,request:Submit,funding:EscrowFunding){
    const digest=recoveryDigest({id,request,funding});
    if(this.verifiedFunding===digest){
      checkFundingFields(funding);
      return fundingTarget(funding.snapshot,funding.member.actor).binding;
    }
    const {tx,target}=validateFunding(request,funding);
    if(tx.id!==id)throw new TradeValidationError("The saved transaction differs from the approved contribution.");
    this.verifiedFunding=digest;
    return target.binding;
  }
  // An ordinary release and a seller pairing reopen the same signed bundle
  // at submit and finalize. Never cache a ruling or a time-dependent check.
  private verifiedPayment?:{digest:string;id:string};
  verifyPayment(request:Submit,payment:TradePayment){
    checkPaymentFields(payment);
    const outcome=details(payment.snapshot).outcome;
    const reusable=outcome===undefined||outcome==="pairing"&&payment.snapshot.maker_role==="seller";
    if(!reusable||payment.takeFunding)return verifyTradePayment(request,payment).tx.id;
    const digest=recoveryDigest({request,payment});
    if(this.verifiedPayment?.digest===digest)return this.verifiedPayment.id;
    const id=verifyTradePayment(request,payment).tx.id;
    this.verifiedPayment={digest,id};
    return id;
  }
  async preparePayment(request:Submit,payment:TradePayment,current:()=>void=()=>{},source?:"observation") {
    const id=this.verifyPayment(request,payment);
    return this.prepare(id,{stage:"submit",protocol:"arket.market.v1",request,payment},current,undefined,source);
  }
  async prepare(id: string, value: FinancialRecord,current:()=>void=()=>{},retained?:LoadedPhase,source?:"observation") {
    if(value.stage==="superseded"&&(!this.operations.get(id)||!supersedesApproval(this.operations.get(id)!,this.operations.get(value.replacement))))
      throw new Error("Financial supersession needs the exact observed cooperative refund, renewed payout or ruling.");
    const phase=retained??await this.phase(id,value.stage);this.checkPhase(phase,id,value.stage);
    const previous=phase.value;
    if(value.stage==="finalize"||value.stage==="observed"||value.stage==="submit"&&previous&&value.payment?.purpose==="recipient-approval"){
      const operation=this.operations.get(id);
      if(operation?.status==="refused")throw new Error("Financial operation was refused.");
      if(operation?.status==="superseded"||!operation&&await this.saved(id,"superseded"))
        throw new Error("Financial approval was superseded by an observed settlement.");
    }
    current();
    if (previous && recoveryDigest(previous) !== recoveryDigest(value))
      throw new TradeValidationError("An exact financial recovery record cannot be replaced.");
    const registered=this.operations.get(id)?.stages.get(value.stage);
    if(previous&&registered&&recoveryDigest(registered)===recoveryDigest(value)){
      const record=phase.record;
      if(!record)throw new Error("Financial recovery record disappeared.");
      // The phase is immutable. Dispatch still checks the latest local
      // receipt and obtains fresh authority before any provider effect.
      return record;
    }
    if(!previous)checkTradePhase(value);
    // Event + known-unsent state commit together. Only locally created phase
    // records get this evidence. A remote record without it is always uncertain.
    const record = await queueRecovery(this.accountID, this.key, entityFor(id, value.stage), value,
      source!=="observation"&&value.stage !== "observed" && value.stage!=="superseded"&&value.stage!=="sale-retired",current,phase);
    const stages = new Map(this.operations.get(id)?.stages);
    // A reopened journal can be called without a prior full audit in fixtures.
    // Fetch just this operation's dependencies, never the account archive.
    if (!stages.has("submit") && value.stage !== "submit") {
      const submit = await this.saved(id, "submit");
      if (submit) stages.set(submit.stage, submit);
    }
    if (!stages.has("finalize") && value.stage === "observed") {
      const final = await this.saved(id, "finalize");
      if (final) stages.set(final.stage, final);
    }
    const donePhase=value.stage==="observed"||value.stage==="superseded"?undefined:await this.phase(id,"observed");
    const done=donePhase?donePhase.record:record;
    if (done && value.stage !== "observed"&&value.stage!=="superseded") {
      const observed = donePhase?.value;
      if (observed) stages.set("observed", observed);
      if (!stages.has("finalize")) {
        const final = await this.saved(id, "finalize");
        if (final) stages.set(final.stage, final);
      }
    }
    current();const latest = this.operations.get(id);
    for (const [stage, saved] of latest?.stages ?? []) stages.set(stage, saved);
    // New phases and provider hints share one coalesced wake-up signal.
    if (value.stage !== "observed" && !latest?.stages.has(value.stage))
      this.reconciliationRequested=true;
    stages.set(value.stage, value);
    const operation = financialOperation(id, stages,latest);
    const terminal=terminalStage(stages);
    if(terminal)operation.backupPending=latest?.stages.has(terminal) ? latest.backupPending :
      (terminal===value.stage ? record : done)?.pending===1;
    this.operations.set(id, operation);
    this.changed(); // The outbox observes committed records independently.
    return record;
  }
  invalidateFinalize(){this.finalizeEpoch++;}
  beginFinalize(){this.finalizeDispatch=undefined;}
  checkFinalize(id:string){
    if(this.finalizeDispatch?.id!==id)throw new Error("Financial finalization requires the current operation’s authorization.");
    this.finalizeDispatch.check();
  }
  async finalizeBarrier(record:Awaited<ReturnType<FinancialJournal["prepare"]>>,authorize:()=>Promise<void>,scope?:()=>string){
    const epoch=this.finalizeEpoch,current=scope?.();
    const unchanged=()=>{
      if(this.finalizeEpoch!==epoch||scope&&scope()!==current)throw new Error("Financial finalization authority changed. Resume the exact saved operation.");
    };
    await authorize();unchanged();
    this.finalizeDispatch={id:record.entity.split(":")[1],check:unchanged};
  }
  measure<T>(id:string,step:string,action:()=>Promise<T>){return measured(this.accountID,id,step,action);}
  async response(id: string,retained?:LoadedPhase): Promise<PendingTx | undefined> {
    if(retained)this.checkPhase(retained,id,"finalize");
    const final = retained?retained.value:await this.saved(id, "finalize");
    if (final?.stage === "finalize") return final.response;
    // Dispatch receipts are mutable. Read their current metadata independently
    // of the immutable payload retained at the beginning of this step.
    const record = await recoveryRecord(this.accountID, entityFor(id, "submit"));
    const event = record?.dispatch?.response;
    if (!event) return undefined;
    const decoded = decodeRecovery(this.key, event, record.dispatch?.responseParts);
    if (decoded.entity !== `receipt:${id}` || decoded.revision !== 1 || decoded.parent !== null)
      throw new TradeValidationError("Invalid financial response receipt.");
    return decoded.payload.response as PendingTx;
  }
  async saveResponse(id: string, response: PendingTx,retained?:SavedRecord,verify?:(reply:PendingTx)=>undefined) {
    const record = retained??await recoveryRecord(this.accountID, entityFor(id, "submit"));
    if (!record||record.entity!==entityFor(id,"submit")) throw new TradeValidationError("Recover the exact submission first.");
    // The SDK needs this response before it signs final checkpoints. Keep an
    // encrypted local receipt; the next phase backs it up with those checkpoints.
    const {event,parts} = recoveryBundle(this.key, {
      domain: "arket.recovery.v2", network: NETWORK,
      entity: `receipt:${id}`, revision: 1, parent: null, payload: { response },
    });
    // A verification error must never abort the write or release the journal
    // before the storage result is known. A failed commit takes precedence.
    let refusal:{error:unknown}|undefined;
    await saveDispatch(this.accountID, record.entity, record.event.id,
      { state: "attempted", response: event, ...(parts?{responseParts:parts}:{}) },undefined,
      verify?()=>{try{verify(response);}catch(error){refusal={error};}}:undefined);
    this.changed();
    if(refusal)throw refusal.error;
  }
  async attempt(record: Awaited<ReturnType<FinancialJournal["prepare"]>>) {
    // Strict local commit immediately before the provider call. Audit may change
    // pending, but cannot reset this to prepared. A crash here stays uncertain.
    await saveDispatch(this.accountID, record.entity, record.event.id,
      { state: "attempted" }, "prepared");
    this.changed();
  }
  async refuseAdmission(id:string,submit:SubmitRecord,record:SavedRecord,current:()=>void,attempt?:{id:string;digest:string}){
    current();
    const request=record.service?.request;
    const eligible=attempt
      ?submit.funding?.snapshot.state==="draft"&&record.dispatch?.state==="attempted"&&
        request?.operation==="execute"&&request.id===attempt.id&&request.digest===attempt.digest
      :record.dispatch?.state==="prepared";
    if(!eligible||!submit.funding||record.entity!==entityFor(id,"submit")||record.dispatch?.response)
      throw new TradeValidationError("Funding refusal needs the exact current submission.");
    await this.saveRefusal(id,submit,current,record);
  }
  // Only after the exact Take returned an authenticated terminal refusal.
  // A taker's signed joint transaction cannot spend without the maker fill.
  // Lack of dispatch metadata on restore is neither proof nor a reason to retry.
  async refuseJoint(id:string,submit:SubmitRecord,record:SavedRecord,current:()=>void){
    await this.run(async()=>{
      current();
      const {dispatch,service}=record;
      if(!submit.funding?.joint||record.entity!==entityFor(id,"submit")||
        dispatch&&dispatch.state!=="prepared"&&dispatch.state!=="attempted"||
        dispatch?.response||dispatch?.responseParts||service&&service.request.operation!=="execute")
        throw new TradeValidationError("The joint refusal needs its exact unresolved submission.");
      const saved=decodeRecovery(this.key,record.event,record.parts);
      if(saved.entity!==record.entity||saved.revision!==1||saved.parent!==null||recoveryDigest(saved.payload)!==recoveryDigest(submit))
        throw new TradeValidationError("The refused contribution differs from the signed joint submission.");
      checkTradePhase(submit);
      this.fundingBinding(id,submit.request,submit.funding);
      await this.saveRefusal(id,submit,current,record);
    });
  }
  // Only the receipt owner calls this after a definitive conflict. A restored
  // submit can lack local dispatch metadata. Never synthesize an observation.
  async retireSellerPairing(signed:SignedTradeCommand,current:()=>void){
    const c=signed.command,p=JSON.parse(c.payload);
    if(c.action!=="pair_bond"||!p.pairingConsent||!p.payout)throw new TradeValidationError("Missing signed seller pairing.");
    const id=parseSubmit(p.payout).tx.id;
    await this.run(async()=>{
      const {value:submit,record}=await this.phase(id,"submit");
      if(!submit)return; // Approval can precede the wallet's first submit.
      const trade=submit.stage==="submit"&&submit.payment;
      if(!trade||submit.stage!=="submit"||c.actor!==trade.member.actor||c.trade_id!==trade.member.id||
        p.generation!==trade.member.generation||c.expected_revision!==p.pairingConsent.command.expected_revision||
        !sameRecoveryValue(p.pairingConsent,details(trade.snapshot).pairingConsent))
        throw new TradeValidationError("The refused pairing belongs to another operation.");
      if(record?.dispatch?.response||record?.dispatch?.state==="acknowledged"||
        await this.saved(id,"finalize")||await this.saved(id,"observed"))
        throw new TradeValidationError("The saved seller pairing already has a provider response.");
      await this.saveRefusal(id,submit,current,undefined,recoveryDigest(p.pairingConsent));
    });
  }
  private async saveRefusal(id:string,submit:SubmitRecord,current:()=>void,record?:SavedRecord,pairingConsent?:string){
    const value={stage:"admission-refused" as const,arkTxid:id,submitDigest:recoveryDigest(submit),...(pairingConsent?{pairingConsent}:{})};
    const stages=new Map(this.operations.get(id)?.stages);
    stages.set("submit",submit);
    stages.set(value.stage,value);
    const operation=financialOperation(id,stages,this.operations.get(id));
    const retained=await queueRecovery(this.accountID,this.key,entityFor(id,value.stage),value,false,current,undefined,record);
    operation.backupPending=retained.pending===1;
    this.operations.set(id,operation);
    this.changed();
  }
  async acknowledge(record: Awaited<ReturnType<FinancialJournal["prepare"]>>) {
    await saveDispatch(this.accountID, record.entity, record.event.id,
      { state: "acknowledged" });
    this.changed();
  }
  // The maker can close after submit, before storing finalize. If a peer or
  // monitor completed this pairing, recover evidence only. Never dispatch,
  // sign or treat a market receipt alone as proof of the Ark outputs.
  recoverPairing(id:string,member:TradeMember,consent:SignedTradeCommand,indexer:Pick<IndexerProvider,"getVtxos"|"getVirtualTxs">,active:string,current:()=>void,proof?:string){
    return this.run(async()=>{
      current();
      const op=this.operations.get(id);
      if(op?.status!=="uncertain"||op.stages.has("finalize"))return;
      const submit=op.stages.get("submit"),payment=submit?.stage==="submit"?submit.payment:undefined;
      const prior=payment&&details(payment.snapshot);
      if(submit?.stage!=="submit"||!payment||payment.purpose||payment.takeFunding||prior?.outcome!=="pairing"||
        payment.snapshot.maker!==member.actor||payment.member.actor!==member.actor||payment.member.id!==member.id||
        prior.generation!==member.generation||!sameRecoveryValue(prior.pairingConsent,consent)||
        this.verifyPayment(submit.request,payment)!==id)
        throw new TradeValidationError("The saved deposit differs from this trade's pairing approval.");
      const parsed=parseSubmit(submit.request),operator=recordedOperator(submit,active);
      if(payment.snapshot.maker_role==="buyer"){
        const keys=[prior.maker.key,prior.arbiter];
        verifyTapscriptSignatures(parsed.tx,0,keys);
        verifyTapscriptSignatures(financialPSBT(payment.checkpointTxs[0]),0,keys);
      }
      const phase=await this.phase(id,"finalize");current();
      if(phase.value)return;
      const response=proof===undefined
        ?await this.response(id,phase)??await indexedSubmission(indexer,parsed,operator,current)
        :pairingReceipt(parsed,payment,operator,proof);
      current();
      if(!await finalizationObserved(indexer,submit.request,response,operator))throw new ProviderConfirmationRequired();
      current();
      const finalCheckpointTxs=paymentCheckpoints(payment,matchCheckpoints(parsed,response.signedCheckpointTxs));
      await this.prepare(id,finalRecord({arkTxid:id,finalCheckpointTxs},response),current,phase,"observation");
      await this.recordObservation(id,submit,current);
    });
  }
  async observeFunding(id:string,submit:SubmitRecord,response:PendingTx,verify:FinancialObserver,current:()=>void,indexed:boolean,done?:LoadedPhase){
    // Persist a complete signed reply before the first fallible output read.
    // Index reconstruction uses local shares, so also require all outputs
    // before marking that receipt observation-only.
    const retain=async()=>{
      const final=finalRecord({arkTxid:id,finalCheckpointTxs:response.signedCheckpointTxs},response);
      await this.prepare(id,final,current,undefined,"observation");
    };
    if(!await verify(submit.request,response,submit,indexed?undefined:retain))return false;
    if(indexed)await retain();
    if(!this.operations.get(id)?.stages.has("finalize"))
      throw new ProviderConfirmationRequired();
    return this.recordObservation(id,submit,current,done);
  }
  observe(id: string, observer: FinancialObserver,current:()=>void=()=>{},retained?:{submit:Extract<FinancialRecord,{stage:"submit"}>;final:Extract<FinancialRecord,{stage:"finalize"}>}): Promise<boolean> {
    // A one-shot submit saves its receipt before checking the outputs. Let
    // it finish the observation commit before taking another phase snapshot.
    // Coalesce late hints into one more check only if that read misses.
    if(this.activeSubmit?.id===id){
      const operation=this.operations.get(id);
      if(operation?.status==="uncertain"){
        if(operation.stages.has("finalize"))this.activeSubmit.recheck=()=>this.observe(id,observer,current);
        return Promise.resolve(false);
      }
    }
    const running = this.observations.get(id);
    if (running) return running;
    const result = this.observeOnce(id, observer,current,retained).finally(() => this.observations.delete(id));
    this.observations.set(id, result);
    return result;
  }
  private async observeOnce(id: string, observer: FinancialObserver,current:()=>void=()=>{},retained?:{submit:Extract<FinancialRecord,{stage:"submit"}>;final:Extract<FinancialRecord,{stage:"finalize"}>}) {
    current();
    if(this.operations.get(id)?.status==="superseded")return false;
    const done=await this.phase(id,"observed");
    if (done.record) {
      const value=done.value;
      if (value?.stage !== "observed" || value.arkTxid !== id)
        throw new TradeValidationError("Invalid financial observation.");
      await this.prepare(id, value,current,done);
      return true;
    }
    const phase=retained?undefined:await this.phase(id,"submit");
    const submit = retained?.submit ?? phase?.value;
    const final = retained?.final ?? await this.saved(id, "finalize");
    if (submit?.stage !== "submit") return false;
    if(submit.funding?.joint)this.fundingBinding(id,submit.request,submit.funding);
    if(!final && submit.funding && this.activeSubmit?.id!==id && this.fundingIndex){
      // Never query a known-unsent transaction. A replica or coordinator
      // import may lack local dispatch metadata even after acceptance.
      const dispatch=phase?.record?.dispatch;
      if(this.operations.get(id)?.status==="refused"||dispatch && (dispatch.state!=="attempted"||dispatch.response))return false;
      const parsed=parseSubmit(submit.request);
      if(parsed.tx.id!==id||!parsed.inputs.every(({input},i)=>i<makerInputCount(submit.funding)||input.tapScriptSig?.length))return false;
      const {reader,active}=this.fundingIndex();
      const response=await indexedSubmission(reader,parsed,recordedSigners(submit,active),current).catch(error=>{
        if(!(error instanceof ProviderConfirmationRequired))throw error;
      });
      if(!response)return false;
      return this.observeFunding(id,submit,response,observer,current,true,done);
    }
    if(final?.stage!=="finalize")return false;
    if (!(await observer(submit.request,final.response,submit))) return false;
    return this.recordObservation(id,submit,current,done);
  }
  private async recordObservation(id:string,submit:SubmitRecord,current:()=>void,done?:LoadedPhase){
    const trade=submit.payment;
    const saleUntil=saleApprovalUntil(submit.funding),spentSale=reserveSpentBy(submit);
    await this.prepare(id, {stage:"observed",arkTxid:id,...trade&&!trade.takeFunding?{tradeID:trade.member.id}:{},
      ...(saleUntil?{saleUntil}:{}),...(spentSale?{spentSale}:{})},current,done);
    return true;
  }
  async replicationChanged(acknowledged?: readonly SavedRecord[]) {
    let changed = false;
    if (acknowledged) {
      for (const record of acknowledged) {
        if (record.pending !== 0 || !record.entity.startsWith("financial:")) continue;
        const [, id, stage] = record.entity.split(":");
        const current = this.operations.get(id);
        if (current?.backupPending && terminalStage(current.stages) === stage) {
          current.backupPending = false;
          changed = true;
        }
      }
      if (changed) this.changed();
      return;
    }
    for (const operation of this.operations.values()) {
      if (!operation.backupPending) continue;
      const stage=terminalStage(operation.stages);
      if(!stage)continue;
      const record=await recoveryRecord(this.accountID,entityFor(operation.id,stage));
      const current=this.operations.get(operation.id);
      if(record?.pending===0 && current?.backupPending && current.stages.has(stage)){
        current.backupPending=false;
        changed=true;
      }
    }
    if (changed) this.changed();
  }
  reconcile(observer: FinancialObserver): Promise<void> {
    this.reconciliationRequested = true;
    if (this.reconciliation) return this.reconciliation;
    this.reconciliation = Promise.resolve().then(async () => {
      try {
        do {
          this.reconciliationRequested = false;
          const unresolved = [...this.operations.values()].filter(o => o.status === "uncertain");
          for (let offset = 0; offset < unresolved.length; offset += 4) {
            await Promise.all(unresolved.slice(offset, offset + 4).map(async operation => {
              try { await this.observe(operation.id, observer); }
              catch { /* Keep exact uncertain work for the next hint/retry. */ }
            }));
          }
          // Include any settlement just observed in this pass.
          for(const old of this.operations.values())if(old.status==="uncertain"){
            const replacement=[...this.operations.values()].find(next=>supersedesApproval(old,next));
            if(replacement)await this.prepare(old.id,{stage:"superseded",replacement:replacement.id});
          }
          // A hint can follow an observation's snapshot but precede its empty
          // result. Coalesce such hints into a fresh pass, even without new phases.
        } while (this.reconciliationRequested);
      } finally {
        // Clear synchronously with the final pass check. Deferring the start
        // ensures the shared promise is installed even when there is no work.
        this.reconciliation = undefined;
      }
    });
    return this.reconciliation;
  }

}

// The SDK builds, selects coins, signs and verifies operator signatures. The
// caller supplies the actual guarded transport and input coverage checks. A
// local receipt is never current authority; both pre-effect barriers remain.
export function journaledOffchainProvider(
  provider: Pick<OperatorProvider, "submitTx" | "finalizeTx"> & {
    submitIndex?:FundingIndex;
    watchFinalization?:(id:string,check:()=>void)=>()=>void;
  },
  journal: FinancialJournal,
  authorize: (id: string, stage: "submit" | "finalize", submit: SubmitRecord) => Promise<void>,
  reconcile: (id: string) => Promise<PendingTx | undefined>,
  observe: FinancialObserver,
  // Only an atomic, durable execute-once transport may recover an uncertain
  // effect. Direct Ark APIs are NOT safe here. Explicit handover uses this to
  // retrieve a saved reply or run bytes proven never attempted by the server;
  // started-without-result always remains uncertain, including process crashes.
  recoverEffect?: Pick<OperatorProvider,"submitTx"|"finalizeTx">,
  authorityScope?:()=>string,
) {
  return {
    submitTx(signedArkTx: string, checkpointTxs: string[],duringCommit?:(reply:PendingTx)=>undefined) {
      const request = { signedArkTx, checkpointTxs: [...checkpointTxs] };
      return journal.runSubmit(request,async (parsed,id) => {
        const phase=await journal.phase(id,"submit");
        const saved=phase.value;
        if(saved?.stage!=="submit")
          throw new TradeValidationError("The exact saved trade submission is required before dispatch.");
        if(phase.record?.dispatch?.state==="refused"||saved.funding&&await journal.saved(id,"admission-refused"))
          throw new TradeValidationError("This exact funding attempt was refused before submission.");
        if(saved.payment&&details(saved.payment.snapshot).outcome==="pairing"&&await journal.saved(id,"admission-refused"))
          throw new TradeValidationError("The seller pairing is no longer available.");
        if(saved.payment?.purpose==="recipient-approval")
          throw new TradeValidationError("This saved recipient approval cannot dispatch a financial effect.");
        if(recoveryDigest(saved.request)!==recoveryDigest(request))
          throw new TradeValidationError("An exact financial recovery record cannot be replaced.");
        const record = await journal.prepare(id,saved,undefined,phase);
        let response = await journal.response(id);
        let indexed=false;
        const accept=async(reply:PendingTx,save:boolean,verify?:typeof duringCommit)=>{
          const pairs=validateSubmissionResponse(parsed,reply);
          if(saved.funding&&includesFundingSignatures(pairs,!!saved.funding.joint)){
            const scope=authorityScope?.();
            const current=()=>{if(authorityScope?.()!==scope)throw new ProviderConfirmationRequired();};
            if(!await journal.observeFunding(id,saved,reply,observe,current,indexed))
              throw new ProviderConfirmationRequired();
          }else if(saved.funding?.joint){
            // No second submit or wallet signature can complete an absent
            // maker checkpoint. Retain every input for exact reconciliation.
            throw new ProviderConfirmationRequired();
          }else if(save){
            // An older operator may return only its own signatures. Do
            // not cache an incomplete or mixed response for resumption.
            if(saved.funding&&parsed.inputs[0].input.tapScriptSig?.length){
              if(pairs.some(({server})=>server.getInput(0).tapScriptSig?.length!==1))
                throw new TradeValidationError("The Ark checkpoint signatures are incomplete.");
              verifySubmissionResponse(parsed,reply,escrowSigner(details(saved.funding.snapshot)));
            }
            // Own a single snapshot across encryption, asynchronous commit
            // and verification, even if the provider reuses its response.
            if(verify)reply={...reply,signedCheckpointTxs:[...reply.signedCheckpointTxs]};
            await journal.saveResponse(id,reply,record,verify);
          }
          return reply;
        };
        if(response)return accept(response,false);
        const fresh = record.dispatch?.state === "prepared";
        if (fresh) {
          try{await journal.measure(id,"submit authorization",()=>authorize(id,"submit",saved));}
          catch(error){
            if(error instanceof FundingAdmissionRefused&&saved.funding){
              await journal.refuseAdmission(id,saved,record,error.current);
              error.retired=true;
            }
            throw error;
          }
          await journal.attempt(record);
          try {
            response = await journal.measure(id,"submit SDK/coordinator",()=>provider.submitTx(request.signedArkTx, request.checkpointTxs));
          } catch(error) {
            if (!(error instanceof ProviderConfirmationRequired)) throw error;
          }
        }
        const direct=response?duringCommit:undefined;
        if (!response) {
          // Prefer the original signed reply. Only resumption of an already
          // saved attempt can consult the guarded executor.
          let pendingLookupFailed = false;
          try { response = await journal.measure(id,"submit pending recovery",()=>reconcile(id)); }
          catch(error) {
            if(!fresh&&!recoverEffect) throw error;
            pendingLookupFailed = true;
          }
          if (!response && !fresh && recoverEffect) {
            await journal.measure(id,"submit authorization",()=>authorize(id,"submit",saved));
            try {
              response=await journal.measure(id,"submit SDK/coordinator recovery",()=>recoverEffect.submitTx(request.signedArkTx,request.checkpointTxs));
            } catch(error) {
              if(!(error instanceof ProviderConfirmationRequired))throw error;
            }
          }
          // Last resort for an ambiguous submit. Prove acceptance only, never
          // completion. Finalization still needs fresh authority and observation.
          if(!response && provider.submitIndex && authorityScope){
            const {reader,active}=provider.submitIndex,operator=recordedSigners(saved,active);
            const scope=authorityScope();
            const current=()=>{if(authorityScope()!==scope)throw new ProviderConfirmationRequired();};
            try{
              response=await journal.measure(id,"submit index recovery",async()=>{
                const receipt=await indexedSubmission(reader,parsed,operator,current);
                verifySubmissionResponse(parsed,receipt,operator);
                indexed=true;
                return receipt;
              });
            }catch{pendingLookupFailed=true;}
            current();
          }
          if (!response) throw new ProviderConfirmationRequired(pendingLookupFailed
            ? "Confirmation is unavailable. The funds for this payment stay reserved."
            : undefined);
        }
        return accept(response,true,direct);
      });
    },
    finalizeTx(arkTxid: string, finalCheckpointTxs: string[]) {
      const request = { arkTxid, finalCheckpointTxs: [...finalCheckpointTxs] };
      return journal.run(async () => {
        journal.beginFinalize();
        const [phase,final]=await Promise.all([journal.phase(arkTxid,"submit"),journal.phase(arkTxid,"finalize")]);
        const submit=phase.value;
        if(submit?.stage==="submit"&&submit.payment?.purpose==="recipient-approval")
          throw new TradeValidationError("This saved recipient approval cannot dispatch a financial effect.");
        const response = await journal.response(arkTxid,final);
        if (submit?.stage !== "submit" || !response)
          throw new TradeValidationError("Recover the exact submission before finalizing.");
        const finalValue = finalRecord(request,response);
        const parsed=parseSubmit(submit.request),pairs=checkFinalization(parsed,finalValue);
        if(submit.funding&&final.value&&includesFundingSignatures(pairs,!!submit.funding.joint)){
          if(!await journal.observe(arkTxid,observe))throw new ProviderConfirmationRequired();
          return;
        }
        if(submit.funding?.joint)throw new ProviderConfirmationRequired();
        const record = await journal.prepare(arkTxid, finalValue,undefined,final);
        const authorizeFinal=()=>journal.finalizeBarrier(record,()=>journal.measure(arkTxid,"finalize authorization",()=>authorize(arkTxid,"finalize",submit)),authorityScope);
        // Only the wallet actually dispatching this exact finalization can
        // start a read early. A stream hint never advances the journal.
        let proof:Promise<boolean>|undefined;
        const dispatch=async(sender:Pick<OperatorProvider,"finalizeTx">)=>{
          const stop=provider.watchFinalization?.(arkTxid,()=>{
            proof??=observe(submit.request,response,submit).catch(()=>false);
          });
          try{await sender.finalizeTx(request.arkTxid,request.finalCheckpointTxs);}
          finally{stop?.();}
        };
        if (record.dispatch?.state === "prepared") {
          await authorizeFinal();
          await journal.attempt(record);
          await journal.measure(arkTxid,"finalize SDK/coordinator",()=>dispatch(provider)).then(
            () => journal.acknowledge(record),
            error => {
              // A lost acknowledgement still allows the ordinary output check below.
              if (!(error instanceof ProviderConfirmationRequired)) throw error;
            },
          );
        } else if (recoverEffect) {
          if(await journal.measure(arkTxid,"exact output recovery",()=>journal.observe(arkTxid,observe,undefined,{submit,final:finalValue}))) return;
          await authorizeFinal();
          await journal.measure(arkTxid,"finalize SDK/coordinator recovery",()=>dispatch(recoverEffect));
          await journal.acknowledge(record);
        }
        // Acknowledged, interrupted and phrase-restored operations use this same
        // completion path. HTTP success alone never produces observed completion.
        const verify:FinancialObserver=async(...args)=>{
          if(proof&&await proof){
            journal.checkFinalize(arkTxid);
            return true;
          }
          // An early miss or failed read must not suppress the post-reply check.
          return observe(...args);
        };
        if (!(await journal.measure(arkTxid,"exact output observation",()=>journal.observe(arkTxid,verify,undefined,{submit,final:finalValue}))))
          throw new ProviderConfirmationRequired();
      }).catch(error=>{journal.invalidateFinalize();throw error;});
    },
  };
}
