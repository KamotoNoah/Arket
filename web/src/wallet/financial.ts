import {ownedContractHandler,ownedContractKey} from "./owned-contract";
import {checkSaleOutput,saleReserveUntil,reserveSpentBy} from "./sale-reserve";
import {RecoveryFailure} from "./types";
import {
  financialPSBT,
  selectedInputs,
  submitID,
  validateSubmissionResponse,
  verifySubmissionResponse,
  type PendingTx,
  type Submit,
} from "./psbt";
import {
  Transaction,
  assertSubmittedArkTxid,
  matchServerCheckpoints,
  verifyTapscriptSignatures,
  P2A,
  Extension,
  deriveDescriptorLeafPubKey,ArkAddress,
  type ArkProvider,
  type IndexerProvider,
} from "@arkade-os/sdk";
import { NETWORK, hex } from "../protocol";
import { decodeRecovery, recoveryBundle, terminalRecoveryRecord, type RecoveryHead, type RecoveryRecord } from "./recovery";
import {
  queueRecovery,
  recoveryRecord,
  saveDispatch,
  acknowledgeRecovery,
  recoveryDigest as digest,
  sameRecoveryValue,
  measured,
  localRecovery,recoveryRecordKeys,type SavedRecord,
} from "./recovery-store";
import type { RecoveryReplicas } from "./recovery";
import { requireExitCoverage, fundingAncestors, readExitPackage, verifyExitGraph, type ExitMaterial, type OwnedExitBuilder } from "./exit";
import { checkPaymentFields, validatePayment, type Payment } from "./payment";
import {assembleEscrowExit, validateEscrowExit, finalizeExitTransaction, type EscrowFunding} from "./escrow-exit";
import {escrowOutput} from "./contracts";
import {validateBoarding,type BoardingRecord,type BoardingObserver} from "./boarding";
import {timings} from "./timings";
import {ProviderConfirmationRequired} from "./types";
import {details,escrowLockHistory,fundingTargets,participant,payouts,rulingUsesBitcoin,type SignedTradeCommand} from "../trade/model";
import {knownSigner} from "../deployment";
import {escrowSigner,sameEscrowLocks} from "../trade/lifecycle";
import {sha256} from "@noble/hashes/sha2.js";

type Finalize = { arkTxid: string; finalCheckpointTxs: string[] };
// Phrase/HD restore cannot reproduce unsent consent or its signature bytes.
export type SubmitRecord = { stage: "submit"; protocol?:"arket.market.v1"; request: Submit; funding?: EscrowFunding; payment?: Payment };
export type FinancialRecord =
  | BoardingRecord
  | SubmitRecord
  // Checkpoints contain exact user signatures; rebuilding after browser loss
  // would change retry bytes. Keep response + finalize in the second barrier.
  | { stage: "finalize"; protocol?:"arket.market.v1"; request: Finalize; response: PendingTx; exits?: ExitMaterial[] }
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
export type FinancialObserver = (request:Submit,response:PendingTx,saved?:SubmitRecord)=>Promise<boolean>;

// A response already signed before a provider change must be verified with
// the key committed by the exact saved operation, never a key from the reply.
export function recordedOperator(saved:SubmitRecord|undefined,active:string){
  const trade=saved?.payment?.trade;
  const signer=trade?escrowSigner(details(trade.snapshot)):saved?.funding?.targets[0]?.binding.keys.operator;
  if(signer===undefined)return active;
  if(!knownSigner(signer,active))throw new Error("Financial operation has an unknown provider key.");
  return signer;
}
const entityFor = (id: string, stage: string) => `financial:${id}:${stage}`;
const psbt = financialPSBT;
// SDK extension data distinguishes a freshly approved review when the same
// spend inputs and payouts would otherwise reproduce a retired transaction ID.
export function fundingRetryPacket(tag:string,action:"publish"|"take"){
  return {type:255,payload:sha256(new TextEncoder().encode("arket."+action+"-retry.v1:"+tag))};
}

// A fresh, bounded Ark read of the exact outputs. Absence is inconclusive: an
// accepted submission can be pending or the indexer can lag. No Bitcoin reads,
// account scan, timeout-based resubmission or claim about current spendability.
export async function finalizationObserved(
  indexer: Pick<IndexerProvider, "getVtxos">,
  request: Submit,
  response: PendingTx,
  operator: string,
) {
  const tx = psbt(request.signedArkTx);
  assertSubmittedArkTxid(response, tx, "financial observation");
  matchServerCheckpoints(response.signedCheckpointTxs, request.checkpointTxs.map(psbt), "financial observation");
  const signed = psbt(response.finalArkTx);
  for (let i = 0; i < signed.inputsLength; i++)
    verifyTapscriptSignatures(signed, i, [operator]);
  const outputs = Array.from({ length: tx.outputsLength }, (_, vout) => ({
    vout, output: tx.getOutput(vout),
  })).filter(({ output }) => {
    const script = output.script && hex(output.script);
    if (script === hex(P2A.script) && output.amount === P2A.amount) return false;
    // OP_RETURN anchors and sub-dust parked change can never become vtxos;
    // their value stays bound by the exact request validation, not by this read.
    if (script?.startsWith("6a")) return false;
    if (!script || !/^5120[0-9a-f]{64}$/.test(script))
      throw new Error("Unsupported financial output script.");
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
      throw new Error("Ark observation differs from the exact authorized outputs.");
    seen.add(coin.vout);
  }
  return seen.size === outputs.length;
}

const validateResponse = validateSubmissionResponse;

export function validateFunding(request: Submit, funding: EscrowFunding) {
  const tx=psbt(request.signedArkTx), targets=funding?.targets;
  if(!funding.destination||!Array.isArray(targets)||targets.length!==1||targets[0]?.vout!==0)
    throw new Error("Escrow funding requires one bound output at index zero.");
  const target=targets[0],script=escrowOutput({...target,txid:tx.id}),output=tx.getOutput(0);
  if(!output?.script||hex(output.script)!==script||output.amount!==BigInt(target.value))
    throw new Error("Escrow funding output, trade or generation differs from the exact terms.");
  if(funding.trade){
    const {action,snapshot,member}=funding.trade;
    checkSaleOutput(funding,tx);
    const expected=fundingTargets(snapshot,member.actor)[0];
    if(!expected||action!==(snapshot.state==="draft"?"publish":"take")||
      member.id!==snapshot.id||member.generation!==expected.binding.generation||
      target.value!==expected.value||!sameRecoveryValue(target.binding,expected.binding))
      throw new Error("Escrow funding differs from the signed publication or take.");
  }
  if(funding.inputs){
    const inputs=selectedInputs(request);
    if(funding.inputs.length!==inputs.length||new Set(funding.inputs.map(c=>c.outpoint)).size!==inputs.length||
      funding.inputs.some(c=>{
        const handler=ownedContractHandler(c.type,c.params);
        const input=inputs.find(i=>`${i.txid}:${i.vout}`===c.outpoint);
        return !handler||!input||typeof c.descriptor!=="string"||hex(handler.createScript(c.params).pkScript)!==input.script||hex(deriveDescriptorLeafPubKey(c.descriptor))!==ownedContractKey(c.type,c.params)||hex(ArkAddress.decode(c.address).pkScript)!==input.script;
      }))throw new Error("Financial funding input locators differ from exact inputs.");
  }
  const owned=funding.owned??[],subdust=funding.subdust??[];
  if(new Set([...targets.map(t=>t.vout),...owned,...subdust.map(change=>change.vout)]).size!==targets.length+owned.length+subdust.length ||
    owned.some(i=>!Number.isInteger(i)||i<0||i>=tx.outputsLength)||
    subdust.some(change=>!Number.isInteger(change.vout)||change.vout<0||change.vout>=tx.outputsLength||
      typeof change.script!=="string"||!/^[0-9a-f]{68}$/.test(change.script)||!change.script.startsWith("6a20")||!Number.isSafeInteger(change.value)||change.value<1||change.value>=330))
    throw new Error("Financial funding change binding differs.");
  if(funding.contracts){
    if(funding.contracts.length!==owned.length||new Set(funding.contracts.map(c=>c.vout)).size!==owned.length||
      funding.contracts.some(c=>!owned.includes(c.vout)||typeof c.descriptor!=="string"||
        hex(ownedContractHandler(c.type??"default",c.params)?.createScript(c.params).pkScript??new Uint8Array())!==hex(tx.getOutput(c.vout).script!)))
      throw new Error("Financial funding HD locators differ from exact owned outputs.");
  }
  const tag=funding.trade?.retryTag;
  const retry=tag?fundingRetryPacket(tag,funding.trade?.action==="publish"?"publish":"take"):undefined;
  const retryScript=retry?hex(Extension.create([{type:()=>retry.type,serialize:()=>retry.payload}]).txOut().script):undefined;
  let extensionSeen=false;
  for(let i=0;i<tx.outputsLength;i++){
    const out=tx.getOutput(i);if(hex(out.script!)===hex(P2A.script)&&out.amount===0n)continue;
    if(out.amount===0n&&retryScript&&hex(out.script!)===retryScript&&!extensionSeen){extensionSeen=true;continue;}
    const parked=subdust.find(change=>change.vout===i);
    if(parked){
      if(hex(out.script!)!==parked.script||out.amount!==BigInt(parked.value))throw new Error("Financial funding subdust change differs.");
      continue;
    }
    if(!targets.some(t=>t.vout===i)&&!owned.includes(i))throw new Error("Financial funding has an unbound output.");
  }
  if(funding.trade && selectedInputs(request).reduce((sum,input)=>sum+input.value,0n)!==Array.from({length:tx.outputsLength},(_,i)=>tx.getOutput(i).amount??0n).reduce((a,b)=>a+b,0n))
    throw new Error("Financial funding must conserve all funds.");
}

function validateFinalExits(submit: Extract<FinancialRecord,{stage:"submit"}>,
  final: Extract<FinancialRecord,{stage:"finalize"}>) {
  // All output packages contain these same immutable signed ancestors. Parse
  // and finalize once per validation, then bind EVERY package to the full set.
  const ancestors=(final.exits?.length?[final.response.finalArkTx,...final.request.finalCheckpointTxs]:[]).map(encoded=>{
    const tx=psbt(encoded);finalizeExitTransaction(tx);
    // SDK id/hex getters serialize/hash on every access. Keep exact bytes for
    // this validation, rather than repeating that work for each graph step.
    return {id:tx.id,hex:tx.hex};
  });
  if(submit.payment) {
    if(submit.funding) throw new Error("Payment and escrow funding consent cannot overlap.");
    validatePayment(submit.request,submit.payment);
    if(final.exits?.length!==submit.payment.owned.length)
      throw new Error("Payment finalization is missing its owned recovery outputs.");
    const tx=psbt(submit.request.signedArkTx);
    for(let i=0;i<submit.payment.owned.length;i++) {
      const vout=submit.payment.owned[i],output=tx.getOutput(vout),exit=final.exits[i];
      const pkg=readExitPackage(exit);
      if(exit.kind!=="exit" || exit.outpoint!==`${tx.id}:${vout}` || exit.script!==hex(output.script!) ||
        BigInt(exit.value)!==output.amount || pkg.sweepAddress!==submit.payment.destination)
        throw new Error("Payment exit differs from the exact owned output or wallet destination.");
      validateFinalAncestors(ancestors,pkg);
    }
    return;
  }
  if(!submit.funding) {
    if(final.exits?.length) throw new Error("Escrow exits have no exact funding terms.");
    return;
  }
  validateFunding(submit.request,submit.funding);
  if(final.exits?.length!==submit.funding.targets.length+(submit.funding.owned?.length??0))
    throw new Error("Escrow finalization is missing its recovery closure.");
  for(let i=0;i<submit.funding.targets.length;i++) {
    const target=submit.funding.targets[i],exit=final.exits[i];
    if(exit.kind!=="escrow" || !exit.escrow || exit.outpoint!==`${final.request.arkTxid}:${target.vout}` ||
      exit.value!==target.value || digest(exit.escrow)!==digest(target.binding))
      throw new Error("Escrow recovery terms, trade or funding generation differ.");
    const pkg=readExitPackage(exit);
    validateEscrowExit({...exit,kind:"escrow",escrow:exit.escrow},pkg);
    if(pkg.sweepAddress!==submit.funding.destination)
      throw new Error("Escrow recovery wallet destination differs.");
    validateFinalAncestors(ancestors,pkg);
  }
  for(let i=0;i<(submit.funding.owned?.length??0);i++){
    const vout=submit.funding.owned![i],exit=final.exits![submit.funding.targets.length+i],out=psbt(submit.request.signedArkTx).getOutput(vout);
    const pkg=readExitPackage(exit);
    if(exit.kind!=="exit"||exit.outpoint!==`${final.request.arkTxid}:${vout}`||exit.script!==hex(out.script!)||BigInt(exit.value)!==out.amount||pkg.sweepAddress!==submit.funding.destination)
      throw new Error("Financial funding change recovery differs.");
    validateFinalAncestors(ancestors,pkg);
  }
}
function validateFinalAncestors(expected:{id:string;hex:string}[],pkg:ReturnType<typeof readExitPackage>) {
  // Bind exact signed Ark/checkpoint transactions as well as target policy.
  for(const tx of expected) {
    if(!pkg.steps.some(step=>step.kind==="bump" && step.parentTxid===tx.id && step.parentHex===tx.hex))
      throw new Error("Recovery graph differs from the exact signed final checkpoints.");
  }
}

// The SDK has no public resume-exact-saved-PSBT API: finalizePendingTxs scans
// account inputs and may re-sign an existing final phase. This small adapter
// retains saved requests and uses only public matching, verification and signing.
export async function resumeFinancial(journal: FinancialJournal,
  provider: Pick<ArkProvider,"submitTx"|"finalizeTx">,id:string,operator:string,
  signCheckpoint:(tx:Transaction,script:string)=>Promise<Transaction>) {
  if(journal.operations.get(id)?.status==="superseded")throw new Error("Financial approval was superseded by an observed settlement.");
  if(journal.operations.get(id)?.status==="refused"||!journal.operations.has(id)&&await journal.saved(id,"admission-refused"))
    throw new Error("Financial operation was refused.");
  const submit=await journal.saved(id,"submit");
  if(submit?.stage!=="submit" || submitID(submit.request)!==id)
    throw new Error("Recover the exact submission before resuming.");
  if(submit.payment?.trade?.purpose==="recipient-approval")
    throw new Error("A recipient approval can only observe its settlement.");
  const final=await journal.saved(id,"finalize");
  if(final?.stage==="finalize") {
    await provider.finalizeTx(id,final.request.finalCheckpointTxs);
    return;
  }
  const response=await provider.submitTx(submit.request.signedArkTx,submit.request.checkpointTxs);
  const pairs=verifySubmissionResponse(submit.request,response,recordedOperator(submit,operator));
  const selected=selectedInputs(submit.request);
  const checkpoints=await Promise.all(pairs.map(async ({server,local})=>{
    const input=selected.find(input=>input.checkpoint.id===local.id)!;
    return btoa(String.fromCharCode(...(await signCheckpoint(server,input.script)).toPSBT()));
  }));
  await provider.finalizeTx(id,checkpoints);
}

// Immutable phase records contain the essentials needed before each effect.
// Local transport evidence is separate from the replica acknowledgement flag.
function terminalStage(stages:Map<string, FinancialRecord>){
  if(stages.has("observed"))return "observed";
  if(stages.has("boarding-aborted"))return "boarding-aborted";
  if(stages.has("superseded"))return "superseded";
  if(stages.has("admission-refused"))return "admission-refused";
}
export function financialOperations(heads: Map<string, RecoveryHead & {pending?:SavedRecord["pending"]}>) {
  const operations = new Map<string, Map<string, FinancialRecord>>();
  for (const [entity, { record }] of heads) {
    if (!entity.startsWith("financial:")) continue;
    const match = /^financial:([0-9a-f]{64}):(submit|finalize|observed|superseded|admission-refused|sale-retired|boarding|boarding-recovery|boarding-finalize|boarding-aborted)$/.exec(entity);
    const value = record.payload as FinancialRecord;
    if (!match || record.entity!==entity || record.revision !== 1 || record.parent !== null || value.stage !== match[2])
      throw new Error("Invalid financial recovery record.");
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
  const terminals=await localRecovery(account,entities.filter(entity=>/:(observed|boarding-aborted|sale-retired)$/.test(entity)));
  const completed=new Set<string>(),observedTrades=new Map<string,string>();
  const held=new Set<string>(),spent=new Set<string>();
  for(const saved of terminals){
    const record=decodeRecovery(key,saved.event,saved.parts);
    if(record.entity!==saved.entity||!terminalRecoveryRecord(record))throw new Error("Financial terminal receipt is invalid.");
    const id=saved.entity.split(":")[1];
    if(record.payload.stage==="sale-retired"){spent.add(id);continue;}
    if(known.has(`financial:${id}:superseded`)||known.has(`financial:${id}:admission-refused`))throw new Error("Financial approval has conflicting terminal receipts.");
    if(record.payload.stage==="observed"&&typeof record.payload.tradeID==="string")observedTrades.set(id,record.payload.tradeID);
    if(typeof record.payload.saleUntil==="number"&&record.payload.saleUntil*1000>Date.now())held.add(id);
    if(typeof record.payload.spentSale==="string")spent.add(record.payload.spentSale);
    if(!known.has(`financial:${id}:submit`)&&!known.has(`financial:${id}:boarding`))
      throw new Error("Financial terminal receipt is missing its original operation.");
    completed.add(id);
  }
  for(const id of held)if(!spent.has(id))completed.delete(id);
  const records=await localRecovery(account,entities.filter(entity=>!completed.has(entity.split(":")[1])));
  const heads=new Map(records.map(saved=>[saved.entity,{...saved,record:decodeRecovery(key,saved.event,saved.parts)}]));
  // An observation may commit immediately before a crash, leaving no
  // supersession yet. Its encrypted trade ID only locates candidate receipts.
  // Reconciliation still verifies the full settlement and approval below.
  const dependencies=new Set<string>(),pendingTrades=new Set<string>();
  for(const {record} of heads.values()){
    const value=record.payload as FinancialRecord;
    if(value.stage==="superseded")dependencies.add(value.replacement);
    if(value.stage==="submit"&&value.payment?.trade?.purpose==="recipient-approval"){
      const id=record.entity.split(":")[1];
      if(!known.has(`financial:${id}:superseded`)&&!known.has(`financial:${id}:finalize`))pendingTrades.add(value.payment.trade.member.id);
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
  if(old?.stage!=="submit"||next?.stage!=="submit"||!old.payment?.trade||!next.payment?.trade||
    approval.stages.has("finalize")||approval.stages.has("observed")||!replacement?.stages.has("observed"))return false;
  const a=old.payment.trade,b=next.payment.trade,d=details(a.snapshot),settled=details(b.snapshot);
  const renewed=settled.readinessProof||d.readinessProof||settled.renewalHistory?.length;
  const dispute=settled.outcome==="dispute",early=settled.outcome==="early_refund";
  if(early||dispute||settled.outcome==="refund"||settled.renewedRelease||renewed&&settled.outcome===undefined){
    const final=replacement.stages.get("finalize");
    const executor=dispute||early?settled.executor:"seller";
    if(old.protocol!=="arket.market.v1"||next.protocol!==old.protocol||final?.stage!=="finalize"||final.protocol!==old.protocol||
      !executor||!next.payment.owned?.length&&!(early&&executor==="buyer")||a.purpose!=="recipient-approval"||a.takeFunding||b.takeFunding||
      b.purpose!==(executor==="buyer"?undefined:"recipient-approval")||
      d.outcome!==undefined||d.renewedRelease||!d.makerBondPaired||!settled.makerBondPaired||
      !settled.readinessProof&&(settled.outcome===undefined||renewed)||
      settled.renewedRelease&&settled.outcome!==undefined||
      a.member.id!==b.member.id||a.member.actor!==b.member.actor||d.generation!==settled.generation||
      a.snapshot.id!==a.member.id||b.snapshot.id!==b.member.id||a.member.generation!==d.generation||b.member.generation!==d.generation||
      d.operator!==settled.operator||d.arbiter!==settled.arbiter||!a.checkpointTxs||!b.checkpointTxs)return false;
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
        if(renewed||!settled.locks.length||!settled.locks.every(lock=>d.locks.some(old=>digest(old)===digest(lock)))||
          digest({locks:JSON.parse(settled.earlyCancellation!.consent.command.payload).locks})!==digest({locks:d.locks}))return false;
      }else if(!escrowLockHistory(b.snapshot,settled).some(locks=>sameEscrowLocks(d.locks,locks)))return false;
      validatePayment(old.request,old.payment);
      // Also verifies the signed ruling and its selection, both refund
      // consents, or the payment report and seller release as applicable.
      validatePayment(next.request,next.payment);
      if(!settled.outcome&&!sameRecoveryValue(payouts(a.snapshot,d),payouts(b.snapshot,settled)))return false;
      const original=psbt(old.request.signedArkTx),paid=psbt(final.response.finalArkTx);
      const signers=[participant(b.snapshot,executor,settled).key,early||dispute||settled.renewedRelease?settled.arbiter:buyer.key,escrowSigner(settled)];
      for(let i=0;i<original.inputsLength;i++)verifyTapscriptSignatures(original,i,[buyer.key]);
      for(let i=0;i<paid.inputsLength;i++)verifyTapscriptSignatures(paid,i,signers);
      for(const cp of final.request.finalCheckpointTxs)verifyTapscriptSignatures(psbt(cp),0,signers);
      return true;
    }catch{return false;}
  }
  return false;
}

function financialOperation(id: string, stages: Map<string, FinancialRecord>,verified?:{submitDigest?:string;finalizeDigest?:string;exitTargets:{txid:string;vout:number}[]}) {
  const started=performance.now();try{
  if(stages.has("boarding")) {
    if(stages.has("submit") || stages.has("finalize")) throw new Error("Financial protocols cannot share an operation.");
    const exitTargets=validateBoarding(id,stages);
    return {id,stages,backupPending:false,exitTargets,submitDigest:undefined,finalizeDigest:undefined,
      status:stages.has("observed") || stages.has("boarding-aborted") ? "observed" as const : "uncertain" as const};
  }
  const submit = stages.get("submit");
  if (submit?.stage !== "submit")
    throw new Error("Financial recovery is missing its exact submission.");
  const submitDigest=digest(submit),sameSubmit=verified?.submitDigest===submitDigest;
  // These are local validation receipts, never recovery data or dispatch
  // authority. Adding a completion/phase must not re-verify immutable consent
  // and ancestor graphs. Hash the complete contents, not just transaction IDs;
  // phrase restore has no receipt and performs full validation.
  if(!sameSubmit){
    if(submitID(submit.request)!==id)throw new Error("Financial recovery is missing its exact submission.");
    if(submit.payment&&submit.funding)throw new Error("Payment and escrow funding consent cannot overlap.");
    // Authenticated market history reserves the exact inputs. Validate current
    // payment or funding policy independently at preparation and dispatch.
    if(submit.protocol==="arket.market.v1"&&(submit.funding||submit.payment)){
      if(submit.payment)checkPaymentFields(submit.payment);
      selectedInputs(submit.request);
    }else {
      if(submit.funding)validateFunding(submit.request,submit.funding);
      if(submit.payment)validatePayment(submit.request,submit.payment);
    }
  }
  const finalize = stages.get("finalize");
  const finalizeDigest=finalize&&digest(finalize);
  if (finalize?.stage === "finalize" && !(sameSubmit&&verified?.finalizeDigest===finalizeDigest)) {
    validateResponse(submit.request, finalize.response);
    if (finalize.request.arkTxid !== id)
      throw new Error("Financial finalization has a different transaction ID.");
    matchServerCheckpoints(finalize.request.finalCheckpointTxs,
      submit.request.checkpointTxs.map(psbt), "financial recovery");
    if(submit.protocol!=="arket.market.v1")validateFinalExits(submit,finalize);
  }
  const observed = stages.get("observed");
  const refusal=stages.get("admission-refused");
  if(refusal?.stage==="admission-refused"){
    if(refusal.arkTxid!==id||refusal.submitDigest!==submitDigest||stages.size!==2)
      throw new Error("Financial refusal differs from the exact unresolved submission.");
    if(refusal.pairingConsent!==undefined){
      const trade=submit.payment?.trade,snapshot=trade?.snapshot,d=snapshot&&details(snapshot);
      if(submit.protocol!=="arket.market.v1"||!submit.payment||trade?.takeFunding||snapshot?.maker_role!=="seller"||
        d?.outcome!=="pairing"||d.makerBondPaired||!d.pairingConsent||digest(d.pairingConsent)!==refusal.pairingConsent)
        throw new Error("Seller pairing refusal differs from the signed approval.");
      validatePayment(submit.request,submit.payment);
    }else if(!submit.funding?.trade)throw new Error("Funding refusal has no exact unsubmitted trade contribution.");
  }
  if (observed?.stage === "observed" && (!finalize || observed.arkTxid !== id))
    throw new Error("Financial observation has no exact finalization.");
  const retired=stages.get("sale-retired"),saleUntil=saleReserveUntil(submit.funding);
  if(retired&&(retired.stage!=="sale-retired"||retired.arkTxid!==id||!saleUntil))
    throw new Error("Sale reserve retirement needs its exact publication.");
  return {
    id, stages, backupPending: false,submitDigest,finalizeDigest,
    saleUntil:retired?undefined:saleUntil,
    exitTargets: refusal?[]:sameSubmit?verified!.exitTargets:Array.from({ length: psbt(submit.request.signedArkTx).outputsLength }, (_, vout) => ({ txid: id, vout })),
    status: refusal?("refused" as const):stages.has("superseded")?("superseded" as const):observed ? ("observed" as const) : ("uncertain" as const),
  };
  }finally{timings.journalValidationMs+=performance.now()-started;}
}

export type FinancialOperation = ReturnType<typeof financialOperation>;

// Display facts from already validated records, not dispatch or retry authority.
export function financialDisplay(operation: FinancialOperation) {
  const submit=operation.stages.get("submit"),batch=operation.stages.get("boarding"),final=operation.stages.get("boarding-finalize");
  const observed=operation.stages.has("observed"),aborted=operation.stages.has("boarding-aborted");
  const status=aborted||operation.status==="superseded"||operation.status==="refused"?"cancelled":
    operation.status==="observed"?operation.backupPending?"observed":"completed":"prepared";
  return {
    observed,aborted,status,
    payment:submit?.stage==="submit"&&submit.payment&&!submit.funding&&!submit.payment.trade?submit.request:undefined,
    batch:batch?.stage==="boarding"?batch.request:undefined,
    batchFinal:final?.stage==="boarding-finalize"?final:undefined,
    kind:batch?.stage==="boarding"?batch.request.withdrawal?"withdrawal":batch.request.renewal?"renewal":"boarding":
      submit?.stage==="submit"&&(submit.funding?.trade||submit.payment?.trade)?"trade":"payment",
  } as const;
}
// This immutable purpose is written ONLY by the recipient's consent path. It
// retains exact signatures/exits but can never submit/finalize through this
// wallet. Older unmarked/uncertain records remain conservative; do not infer it
// from replica ACKs, restored dispatch flags or missing coordinator receipts.
export function recipientAuthorizationOnly(operation:FinancialOperation){
  const submit=operation.stages.get("submit");
  return submit?.stage==="submit"&&submit.payment?.trade?.purpose==="recipient-approval"&&!operation.stages.has("finalize");
}

type LoadedPhase={owner:FinancialJournal;id:string;stage:FinancialRecord["stage"];record:SavedRecord|undefined;decoded?:RecoveryRecord;value?:FinancialRecord};

export class FinancialJournal {
  private history?:Promise<void>;
  loadHistory(current:()=>boolean){
    return this.history??=(async()=>{
      const records=await localRecovery(this.accountID,"financial:");
      if(!current())throw new Error("Wallet session changed.");
      const operations=financialOperations(new Map(records.map(saved=>[saved.entity,{...saved,record:decodeRecovery(this.key,saved.event,saved.parts)}])));
      if(!current())throw new Error("Wallet session changed.");
      for(const operation of operations)if(!this.operations.has(operation.id))this.operations.set(operation.id,operation);
    })().catch(error=>{this.history=undefined;throw error;});
  }
  readonly retainedInputs=new Map<string,{txid:string;vout:number}>();
  retainInputs(points:Iterable<{txid:string;vout:number}>){
    for(const point of points)this.retainedInputs.set(`${point.txid}:${point.vout}`,point);
  }
  readonly operations = new Map<string, FinancialOperation>();
  private reconciliation?: Promise<void>;
  private reconciliationRequested = false;
  private queue: Promise<unknown> = Promise.resolve();
  private observations = new Map<string, Promise<boolean>>();
  private finalizeEpoch=0;
  private finalizeDispatch?:{id:string;check:()=>void};
  constructor(
    private readonly accountID: string,
    private readonly key: Uint8Array,
    private replicas: RecoveryReplicas | undefined,
    recovered: FinancialOperation[] = [],
    private readonly changed: () => void = () => {},
    private readonly replicate: () => void = () => {},
  ) {
    for (const operation of recovered) this.operations.set(operation.id, operation);
  }
  configureReplicas(replicas:RecoveryReplicas){this.invalidateFinalize();this.replicas=replicas;}
  run<T>(action: () => Promise<T>): Promise<T> {
    const queued=performance.now();
    const result = this.queue.then(()=>{timings.financialQueueMs+=performance.now()-queued;return action();});
    this.queue = result.catch(() => {});
    return result;
  }
  async phase(id:string,stage:FinancialRecord["stage"]):Promise<LoadedPhase>{
    const record=await recoveryRecord(this.accountID,entityFor(id,stage));
    if(!record)return {owner:this,id,stage,record:undefined};
    const decoded=decodeRecovery(this.key,record.event,record.parts),value=decoded.payload as FinancialRecord;
    if(decoded.entity!==entityFor(id,stage)||decoded.revision!==1||decoded.parent!==null||value.stage!==stage||record.digest!==undefined&&record.digest!==digest(value))
      throw new Error("Invalid financial recovery record.");
    return {owner:this,id,stage,record,decoded,value};
  }
  async saved(id:string,stage:FinancialRecord["stage"]){return (await this.phase(id,stage)).value;}
  private checkPhase(phase:LoadedPhase,id:string,stage:FinancialRecord["stage"]){
    if(phase.owner!==this||phase.id!==id||phase.stage!==stage)throw new Error("Financial recovery phase belongs to another operation or session.");
  }
  // Funding consent is saved before submit; phrase/SDK discovery cannot recover
  // trade/generation terms. The caller checks its generation key and operator.
  async prepareFunding(request: Submit, funding: EscrowFunding, retained?: LoadedPhase) {
    validateFunding(request,funding);
    if(!funding.trade)await requireExitCoverage(this.accountID,this.key,request,funding.destination);
    return this.prepare(submitID(request),{stage:"submit",...(funding.trade?{protocol:"arket.market.v1" as const}:{}),request,funding},undefined,retained);
  }
  async preparePayment(request:Submit,payment:Payment,current:()=>void=()=>{}) {
    validatePayment(request,payment);
    if(!payment.trade)await requireExitCoverage(this.accountID,this.key,request,payment.destination);
    return this.prepare(submitID(request),{stage:"submit",...(payment.trade?{protocol:"arket.market.v1" as const}:{}),request,payment},current);
  }
  async finalRecord(submit: Extract<FinancialRecord,{stage:"submit"}>, request: Finalize, response: PendingTx,ownedExit?:OwnedExitBuilder,retained?:LoadedPhase) {
    const started=performance.now();
    try{return await this.buildFinalRecord(submit,request,response,ownedExit,retained);}
    finally{timings.verificationMs+=performance.now()-started;}
  }
  private async buildFinalRecord(submit: Extract<FinancialRecord,{stage:"submit"}>, request: Finalize, response: PendingTx,ownedExit?:OwnedExitBuilder,retained?:LoadedPhase) {
    if(retained)this.checkPhase(retained,request.arkTxid,"finalize");
    const saved=retained?retained.value:await this.saved(request.arkTxid,"finalize");
    if(saved?.stage==="finalize") {
      if(digest(saved.request)!==digest(request) || digest(saved.response)!==digest(response))
        throw new Error("An exact financial recovery record cannot be replaced.");
      // The exact saved phase is validated on journal registration (including
      // restore). prepare() authenticates and compares it before reuse. Do not
      // parse/verify its immutable ancestor graph again on readiness hints.
      return saved; // Preserve package timestamps, witnesses and ciphertext too.
    }

    const final:Extract<FinancialRecord,{stage:"finalize"}>={stage:"finalize",request,response};
    // Current market recovery saves exact requests/responses and public locators.
    // Complete ancestry is independent background work, not signing authority.
    if(submit.protocol==="arket.market.v1")return {...final,protocol:"arket.market.v1" as const};
    const destination=submit.funding?.destination ?? submit.payment?.destination;
    if(destination) {
      const materials=await requireExitCoverage(this.accountID,this.key,submit.request,destination);
      const {transactions,roots}=fundingAncestors(materials,request.finalCheckpointTxs,response.finalArkTx);
      final.exits=[];
      for(const target of submit.funding?.targets ?? []) {
        const exit=assembleEscrowExit({...target,txid:request.arkTxid},destination,transactions,roots);
        // Only authenticated roots from previously verified input packages are
        // trusted here. Every NEW signed path is checked offline by btcd. No
        // operator availability or post-finalization lookup is needed for exit.
        await verifyExitGraph(exit);
        final.exits.push(exit);
      }
      for(const vout of submit.payment?.owned ?? submit.funding?.owned ?? []) {
        if(!ownedExit) throw new Error("The wallet must prepare exact owned-output recovery before finalize.");
        const output=psbt(submit.request.signedArkTx).getOutput(vout);
        const exit=await ownedExit({txid:request.arkTxid,vout,script:hex(output.script!),value:Number(output.amount)},transactions,roots,destination);
        await verifyExitGraph(exit);final.exits.push(exit);
      }
      validateFinalExits(submit,final);
    }
    return final;
  }
  async prepare(id: string, value: FinancialRecord,current:()=>void=()=>{},retained?:LoadedPhase) {
    if(value.stage==="superseded"&&(!this.operations.get(id)||!supersedesApproval(this.operations.get(id)!,this.operations.get(value.replacement))))
      throw new Error("Financial supersession needs the exact observed cooperative refund, renewed payout or ruling.");
    const phase=retained??await this.phase(id,value.stage);this.checkPhase(phase,id,value.stage);
    const previous=phase.value;
    if(value.stage==="finalize"||value.stage==="observed"||value.stage==="submit"&&previous&&value.payment?.trade?.purpose==="recipient-approval"){
      const operation=this.operations.get(id);
      if(operation?.status==="refused")throw new Error("Financial operation was refused.");
      if(operation?.status==="superseded"||!operation&&await this.saved(id,"superseded"))
        throw new Error("Financial approval was superseded by an observed settlement.");
    }
    current();
    if (previous && digest(previous) !== digest(value))
      throw new Error("An exact financial recovery record cannot be replaced.");
    const registered=this.operations.get(id)?.stages.get(value.stage);
    if(previous&&registered&&digest(registered)===digest(value)){
      const record=phase.record;
      if(!record)throw new Error("Financial recovery record disappeared.");
      // This phase already passed complete validation in this journal. Replica
      // ACK and dispatch flags remain in the current row; checkpoint/authority
      // still run before an effect. No re-registration or repeated graph work.
      return record;
    }
    // Event + known-unsent state commit together. Only locally created phase
    // records get this evidence. A remote record without it is always uncertain.
    const record = await queueRecovery(this.accountID, this.key, entityFor(id, value.stage), value,
      value.stage !== "observed" && value.stage!=="boarding-aborted"&&value.stage!=="superseded"&&value.stage!=="sale-retired",current,phase);
    const stages = new Map(this.operations.get(id)?.stages);
    // A reopened journal can be called without a prior full audit in fixtures.
    // Fetch just this operation's dependencies, never the account archive.
    if (!stages.has("submit") && !stages.has("boarding") && value.stage !== "submit" && value.stage!=="boarding") {
      const submit = await this.saved(id, "submit") ?? await this.saved(id,"boarding");
      if (submit) stages.set(submit.stage, submit);
    }
    if (!stages.has("finalize") && value.stage === "observed") {
      const final = await this.saved(id, "finalize") ?? await this.saved(id,"boarding-finalize");
      if (final) stages.set(final.stage, final);
    }
    const donePhase=value.stage==="observed"||value.stage==="superseded"?undefined:await this.phase(id,"observed");
    const done=donePhase?donePhase.record:record;
    if (done && value.stage !== "observed"&&value.stage!=="superseded") {
      const observed = donePhase?.value;
      if (observed) stages.set("observed", observed);
      if (!stages.has("finalize")) {
        const final = await this.saved(id, "finalize") ?? await this.saved(id,"boarding-finalize");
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
    this.changed(); // Registration precedes checkpoint/dispatch, including fresh operations.
    if ((value.stage === "observed" || value.stage==="boarding-aborted"||value.stage==="superseded"||value.stage==="sale-retired") && record.pending) this.replicate();
    return record;
  }
  async checkpoint(record: Awaited<ReturnType<FinancialJournal["prepare"]>>) {
    const submit=this.operations.get(record.entity.split(":")[1])?.stages.get("submit");
    if(submit?.stage==="submit"&&submit.protocol==="arket.market.v1"){
      this.replicate();
      return;
    }
    return this.measure(record.entity.split(":")[1],record.entity.split(":").at(-1)+" replica barrier",async()=>{
      if(!this.replicas)throw new RecoveryFailure("unavailable");
      await this.replicas.checkpoint(record.event,record.parts);
      await acknowledgeRecovery(this.accountID, record.entity, record.event.id);
    });
  }
  invalidateFinalize(){this.finalizeEpoch++;}
  beginFinalize(){this.finalizeDispatch=undefined;}
  checkFinalize(id:string){if(this.finalizeDispatch?.id===id)this.finalizeDispatch.check();}
  async finalizeBarrier(record:Awaited<ReturnType<FinancialJournal["prepare"]>>,authorize:()=>Promise<void>,scope?:()=>string){
    const epoch=this.finalizeEpoch,current=scope?.();
    const unchanged=()=>{
      if(this.finalizeEpoch!==epoch||scope&&scope()!==current)throw new Error("Financial finalization authority changed. Resume the exact saved operation.");
    };
    await this.checkpoint(record);unchanged();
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
      throw new Error("Invalid financial response receipt.");
    return decoded.payload.response as PendingTx;
  }
  async saveResponse(id: string, response: PendingTx,retained?:SavedRecord) {
    const record = retained??await recoveryRecord(this.accountID, entityFor(id, "submit"));
    if (!record||record.entity!==entityFor(id,"submit")) throw new Error("Recover the exact submission first.");
    // The SDK needs this response before it signs final checkpoints. Keep an
    // encrypted local receipt; the next phase backs it up with those checkpoints.
    const {event,parts} = recoveryBundle(this.key, {
      domain: "arket.recovery.v2", network: NETWORK,
      entity: `receipt:${id}`, revision: 1, parent: null, payload: { response },
    });
    await saveDispatch(this.accountID, record.entity, record.event.id,
      { state: "attempted", response: event, ...(parts?{responseParts:parts}:{}) });
    this.changed();
  }
  async attempt(record: Awaited<ReturnType<FinancialJournal["prepare"]>>) {
    // Strict local commit immediately before the provider call. Audit may change
    // pending, but cannot reset this to prepared. A crash here stays uncertain.
    await saveDispatch(this.accountID, record.entity, record.event.id,
      { state: "attempted" }, "prepared");
    this.changed();
  }
  async refuseAdmission(id:string,submit:SubmitRecord,record:SavedRecord,current:()=>void){
    current();
    if(!submit.funding?.trade||record.entity!==entityFor(id,"submit")||record.dispatch?.state!=="prepared"||record.dispatch.response)
      throw new Error("Funding refusal needs the current locally prepared submission.");
    await this.saveRefusal(id,submit,current,record);
  }
  // Only the receipt owner calls this after a definitive conflict. A restored
  // submit can lack local dispatch metadata. Never synthesize an observation.
  async retireSellerPairing(signed:SignedTradeCommand,current:()=>void){
    const c=signed.command,p=JSON.parse(c.payload);
    if(c.action!=="pair_bond"||!p.pairingConsent||!p.payout)throw new Error("Missing signed seller pairing.");
    const id=submitID(p.payout);
    await this.run(async()=>{
      const {value:submit,record}=await this.phase(id,"submit");
      if(!submit)return; // Approval can precede the wallet's first submit.
      const trade=submit.stage==="submit"&&submit.payment?.trade;
      if(!trade||submit.stage!=="submit"||c.actor!==trade.member.actor||c.trade_id!==trade.member.id||
        p.generation!==trade.member.generation||c.expected_revision!==p.pairingConsent.command.expected_revision||
        !sameRecoveryValue(p.pairingConsent,details(trade.snapshot).pairingConsent))
        throw new Error("The refused pairing belongs to another operation.");
      if(record?.dispatch?.response||record?.dispatch?.state==="acknowledged"||
        await this.saved(id,"finalize")||await this.saved(id,"observed"))
        throw new Error("The saved seller pairing already has a provider response.");
      await this.saveRefusal(id,submit,current,undefined,digest(p.pairingConsent));
    });
  }
  private async saveRefusal(id:string,submit:SubmitRecord,current:()=>void,record?:SavedRecord,pairingConsent?:string){
    const value={stage:"admission-refused" as const,arkTxid:id,submitDigest:digest(submit),...(pairingConsent?{pairingConsent}:{})};
    const stages=new Map(this.operations.get(id)?.stages);
    stages.set("submit",submit);
    stages.set(value.stage,value);
    const operation=financialOperation(id,stages,this.operations.get(id));
    const retained=await queueRecovery(this.accountID,this.key,entityFor(id,value.stage),value,false,current,undefined,record);
    operation.backupPending=retained.pending===1;
    this.operations.set(id,operation);
    this.changed();
    if(retained.pending)this.replicate();
  }
  async acknowledge(record: Awaited<ReturnType<FinancialJournal["prepare"]>>) {
    await saveDispatch(this.accountID, record.entity, record.event.id,
      { state: "acknowledged" });
    this.changed();
  }
  observe(id: string, observer: FinancialObserver,batchObserver?:BoardingObserver,current:()=>void=()=>{},retained?:{submit:Extract<FinancialRecord,{stage:"submit"}>;final:Extract<FinancialRecord,{stage:"finalize"}>}): Promise<boolean> {
    const running = this.observations.get(id);
    if (running) return running;
    const result = this.observeOnce(id, observer,batchObserver,current,retained).finally(() => this.observations.delete(id));
    this.observations.set(id, result);
    return result;
  }
  private async observeOnce(id: string, observer: FinancialObserver,batchObserver?:BoardingObserver,current:()=>void=()=>{},retained?:{submit:Extract<FinancialRecord,{stage:"submit"}>;final:Extract<FinancialRecord,{stage:"finalize"}>}) {
    current();
    if(this.operations.get(id)?.status==="superseded")return false;
    if(!retained&&await this.saved(id,"boarding-aborted")) return true;
    const done=await this.phase(id,"observed");
    if (done.record) {
      const value=done.value;
      if (value?.stage !== "observed" || value.arkTxid !== id)
        throw new Error("Invalid financial observation.");
      await this.prepare(id, value,current,done);
      return true;
    }
    const submit = retained?.submit ?? await this.saved(id, "submit");
    const final = retained?.final ?? await this.saved(id, "finalize");
    if(!submit && batchObserver) {
      const initial=await this.saved(id,"boarding"),batch=await this.saved(id,"boarding-finalize");
      if(initial?.stage!=="boarding" || batch?.stage!=="boarding-finalize")return false;
      // Swept recovery's graph arrives after partial disclosure. A prepared
      // local graph alone is not completion: both copies must be verified first.
      if(initial.request.sweptRecovery){
        const graph=await recoveryRecord(this.accountID,entityFor(id,"boarding-finalize"));
        if(!graph||graph.pending)return false;
      }
      if(!(await batchObserver(initial,batch)))return false;
      await this.prepare(id,{stage:"observed",arkTxid:id},current,done);return true;
    }
    if (submit?.stage !== "submit" || final?.stage !== "finalize") return false;
    if (!(await observer(submit.request,final.response,submit))) return false;
    const trade=submit.payment?.trade;
    const saleUntil=saleReserveUntil(submit.funding),spentSale=reserveSpentBy(submit);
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
  reconcile(observer: FinancialObserver,batchObserver?:BoardingObserver): Promise<void> {
    this.reconciliationRequested = true;
    if (this.reconciliation) return this.reconciliation;
    this.reconciliation = Promise.resolve().then(async () => {
      try {
        do {
          this.reconciliationRequested = false;
          const unresolved = [...this.operations.values()].filter(o => o.status === "uncertain");
          for (let offset = 0; offset < unresolved.length; offset += 4) {
            await Promise.all(unresolved.slice(offset, offset + 4).map(async operation => {
              try { await this.observe(operation.id, observer,batchObserver); }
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
  provider: Pick<ArkProvider, "submitTx" | "finalizeTx">,
  journal: FinancialJournal,
  authorize: (id: string, stage: "submit" | "finalize", submit: SubmitRecord) => Promise<void>,
  reconcile: (id: string) => Promise<PendingTx | undefined>,
  observe: FinancialObserver,
  // Only an atomic, durable execute-once transport may recover an uncertain
  // effect. Direct Ark APIs are NOT safe here. Explicit handover uses this to
  // retrieve a saved reply or run bytes proven never attempted by the server;
  // started-without-result always remains uncertain, including process crashes.
  recoverEffect?: Pick<ArkProvider,"submitTx"|"finalizeTx">,
  ownedExit?: OwnedExitBuilder,
  checkpointScope?:()=>string,
) {
  return {
    submitTx(signedArkTx: string, checkpointTxs: string[]) {
      const request = { signedArkTx, checkpointTxs: [...checkpointTxs] };
      return journal.run(async () => {
        const id = submitID(request);
        const phase=await journal.phase(id,"submit");
        const saved=phase.value ?? {stage:"submit" as const,request};
        if(saved.stage!=="submit")throw new Error("Invalid financial submission.");
        if(phase.record?.dispatch?.state==="refused"||saved.funding?.trade&&await journal.saved(id,"admission-refused"))
          throw new Error("This exact funding attempt was refused before submission.");
        if(saved.payment?.trade&&details(saved.payment.trade.snapshot).outcome==="pairing"&&await journal.saved(id,"admission-refused"))
          throw new Error("The seller pairing is no longer available.");
        if(saved.payment?.trade?.purpose==="recipient-approval")
          throw new Error("This saved recipient approval cannot dispatch a financial effect.");
        if(phase.value && digest(saved.request)!==digest(request))
          throw new Error("An exact financial recovery record cannot be replaced.");
        const record = await journal.prepare(id,saved,undefined,phase);
        let response = await journal.response(id);
        if (response) {
          validateResponse(request, response);
          return response;
        }
        const fresh = record.dispatch?.state === "prepared";
        if (fresh) {
          await journal.checkpoint(record);
          try{await journal.measure(id,"submit authorization",()=>authorize(id,"submit",saved));}
          catch(error){
            if(error instanceof FundingAdmissionRefused&&saved.funding?.trade){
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
        if (!response) {
          // An interrupted submit gets one read of its signed response. Only
          // resumption of an already saved attempt can consult the guarded executor.
          let pendingLookupFailed = false;
          try { response = await journal.measure(id,"submit pending recovery",()=>reconcile(id)); }
          catch(error) {
            if(!fresh&&!recoverEffect) throw error;
            pendingLookupFailed = true;
          }
          if (!response && !fresh && recoverEffect) {
            await journal.checkpoint(record);
            await journal.measure(id,"submit authorization",()=>authorize(id,"submit",saved));
            try {
              response=await journal.measure(id,"submit SDK/coordinator recovery",()=>recoverEffect.submitTx(request.signedArkTx,request.checkpointTxs));
            } catch(error) {
              if(!(error instanceof ProviderConfirmationRequired))throw error;
            }
          }
          if (!response) throw new ProviderConfirmationRequired(pendingLookupFailed
            ? "Confirmation is unavailable. The funds for this payment stay reserved."
            : undefined);
        }
        validateResponse(request, response);
        await journal.saveResponse(id, response,record);
        return response;
      });
    },
    finalizeTx(arkTxid: string, finalCheckpointTxs: string[]) {
      const request = { arkTxid, finalCheckpointTxs: [...finalCheckpointTxs] };
      return journal.run(async () => {
        journal.beginFinalize();
        const [phase,final]=await Promise.all([journal.phase(arkTxid,"submit"),journal.phase(arkTxid,"finalize")]);
        const submit=phase.value;
        if(submit?.stage==="submit"&&submit.payment?.trade?.purpose==="recipient-approval")
          throw new Error("This saved recipient approval cannot dispatch a financial effect.");
        const response = await journal.response(arkTxid,final);
        if (submit?.stage !== "submit" || !response)
          throw new Error("Recover the exact submission before finalizing.");
        validateResponse(submit.request, response);
        matchServerCheckpoints(request.finalCheckpointTxs,
          submit.request.checkpointTxs.map(psbt), "financial finalize");
        const finalValue = await journal.measure(arkTxid,"finalize exit construction/verification",()=>journal.finalRecord(submit,request,response,ownedExit,final));
        const record = await journal.prepare(arkTxid, finalValue,undefined,final);
        if (record.dispatch?.state === "prepared") {
          // One barrier includes the operator response and the exact signed
          // final checkpoints. Neither gets its own sequential relay round trip.
          await journal.finalizeBarrier(record,()=>journal.measure(arkTxid,"finalize authorization",()=>authorize(arkTxid,"finalize",submit)),checkpointScope);
          await journal.attempt(record);
          await journal.measure(arkTxid,"finalize SDK/coordinator",()=>provider.finalizeTx(request.arkTxid, request.finalCheckpointTxs)).then(
            () => journal.acknowledge(record),
            error => {
              // A lost acknowledgement still allows the ordinary output check below.
              if (!(error instanceof ProviderConfirmationRequired)) throw error;
            },
          );
        } else if (recoverEffect) {
          if(await journal.measure(arkTxid,"exact output recovery",()=>journal.observe(arkTxid,observe,undefined,undefined,{submit,final:finalValue}))) return;
          await journal.checkpoint(record);
          await journal.measure(arkTxid,"finalize authorization",()=>authorize(arkTxid,"finalize",submit));
          await journal.measure(arkTxid,"finalize SDK/coordinator recovery",()=>recoverEffect.finalizeTx(request.arkTxid,request.finalCheckpointTxs));
          await journal.acknowledge(record);
        }
        // Acknowledged, interrupted and phrase-restored operations use this same
        // completion path. HTTP success alone never produces observed completion.
        if (!(await journal.measure(arkTxid,"exact output observation",()=>journal.observe(arkTxid, observe,undefined,undefined,{submit,final:finalValue}))))
          throw new ProviderConfirmationRequired();
      }).catch(error=>{journal.invalidateFinalize();throw error;});
    },
  };
}
