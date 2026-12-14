import {CHAIN,NETWORK} from "../deployment";
import mainnetSolver from "./mainnet-solver.json" with { type: "json" };
import {arkBalanceView} from "./ark";
import { paymentAmount } from "../protocol";
import {FinancialPending,WalletRefusal,lightningAttemptStatus,lightningRecordIssue,type WalletState, type WalletCommand} from "./types";
import type { WalletKeys } from "./keys";
import { ArkAddress, contractSigner, claimWithPreimageIdentity,
  HDDescriptorProvider,InMemoryWalletRepository,deriveDescriptorLeafPubKey,resolveDescriptorSigner,Transaction,scriptFromTapLeafScript,
  TxWeightEstimator,serializeExitPackage,OnchainWallet,
  type MnemonicIdentity,type Wallet } from "@arkade-os/sdk";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {lightningInvoice} from "./invoice";
import {preimageForSwapRecord,verifyReceiveInvoice,MIN_CLAIM_WINDOW_SECONDS,rebuildRfqSwap,rfqSignerOf,rfqClaimSecretOf} from "@arkade-os/swap/protocol";
import {SwapRefusal,QuoteExpired,QuoteVerificationFailed,DiscoverySnapshotUnavailable,UnsupportedRoute,AmbiguousDestination,AmountMismatch,AmountEncodingUnsupported,createSwapClient,restoreSwapRecord,type SwapClient,type Quote,type SwapRecord,type CorridorSwapRecord,type SwapUpdate} from "@arkade-os/swap";
import { hex, unhex } from "../protocol";
import { type RecoveryHead, type RecoveryRecord } from "./recovery";
import { queueRecovery } from "./recovery-store";
import { captureExitAncestors,signedExitAncestors,finalizeExitTransaction } from "./escrow-exit";
import { bitcoinExitProvider,exitCollectionReader,fundingAncestors,prepareSavedOwnedExit,requireExitCoverage,savedOwnedExit,
  verifyExitMaterial,verifyExitGraph,mergeExitRoots,readExitPackage,exitInputs,type ExitMaterial } from "./exit";

// Only closed SDK categories and bounded numeric refusal facts cross the worker.
// Provider text may contain the full invoice; never expose its raw message/cause.
export function lightningQuoteError(error:unknown):{error:string;detail?:string}{
  if(error instanceof SwapRefusal){
    const messages:Record<string,string>={
      invoice_expired:"This invoice has expired. Ask for a new invoice.",
      amount_out_of_range:"The Lightning provider cannot quote this amount. Ask for a different amount or payment method.",
      exposure_cap:"The Lightning provider has reached its capacity. Try again later or use Ark.",
      pricing_unavailable:"The Lightning provider cannot price this payment right now. Try again later.",
      rate_limited:"The Lightning provider is receiving too many requests. Wait before trying again.",
      unsupported_pair:"The Lightning provider does not support this payment route. Ask for an Ark address.",
      unsupported_payload:"The Lightning provider does not support this invoice. Ask for a new invoice or an Ark address.",
      quote_conflict:"The provider reports an existing quotation conflict. Check the original payment before trying again.",
    };
    const known=Object.hasOwn(messages,error.reason);
    const detail=[known?error.reason:"provider_refusal",error.errorCode,
      error.actual!==undefined?`actual: ${error.actual}`:undefined,error.limit!==undefined?`limit: ${error.limit}`:undefined,error.unit].filter(Boolean).join(" · ");
    return {error:error.errorCode==="invoice_cltv_too_large"?
      "This invoice requires a longer Lightning timelock than the provider accepts. Ask for another invoice or use Ark.":
      error.errorCode==="invoice_wrong_network"?"The provider rejected this invoice's network. Ask for an invoice on your wallet’s network.":
      known?messages[error.reason]:"The Lightning provider declined this quotation. Ask for another invoice or payment method.",detail};
  }
  if(error instanceof QuoteExpired)return {error:"The provider's quote expired. Try again to review a fresh quote.",detail:"QuoteExpired"};
  if(error instanceof QuoteVerificationFailed)return {error:"The provider's quote did not match the required payment terms. Nothing was submitted.",detail:`QuoteVerificationFailed · ${error.check}`};
  if(error instanceof DiscoverySnapshotUnavailable)return {error:"Lightning provider discovery is unavailable. Try again when the connection returns.",detail:"DiscoverySnapshotUnavailable"};
  if(error instanceof UnsupportedRoute)return {error:"No available Lightning provider supports this payment route. Try again later or use Ark.",detail:"UnsupportedRoute"};
  if(error instanceof AmbiguousDestination||error instanceof AmountMismatch||error instanceof AmountEncodingUnsupported)
    return {error:"Check the invoice's network and whole-sat amount. Ask for a new invoice if needed.",detail:error.name};
  if(error instanceof Error&&(error.name==="RelayUnavailable"||error.message.startsWith("no relay accepted the RFQ message:")))
    return {error:"The Lightning messaging service is unavailable. Try again when it reconnects. Recovery backup settings do not control this connection.",detail:"solver_transport_unavailable"};
  if(error instanceof Error&&/^no solver reply within [0-9]+ms$/.test(error.message))
    return {error:"The Lightning provider did not reply. Try again later; no payment was submitted.",detail:"solver_reply_timeout"};
  return {error:"The quotation could not be prepared. Try again or edit the payment. No payment was submitted.",detail:"quote_unavailable"};
}

export const CLAIM_MARGIN_SECONDS=60;

// Read the current SDK record through its public covenant/profile validators.
// This is an ephemeral exit-policy view, never another persisted swap format.
export function lightningExitTerms(record:CorridorSwapRecord){
  if(record.family!=="rfq"||!["lightning_receive","lightning_send"].includes(record.kind)||!record.lockupParams)
    throw new Error("Lightning Bitcoin recovery needs current SDK terms.");
  const native={...record,amount:Number(record.give.amount),lockupSpendTxids:record.lockupSpendTxids?[...record.lockupSpendTxids]:undefined};
  const lockup=rebuildRfqSwap(native,record.lockupParams).lockup!.script;
  function arg(value:unknown,size:number){
    if(value instanceof Uint8Array&&value.length===33&&size===32)value=value.subarray(1);
    if(!(value instanceof Uint8Array)||value.length!==size)throw new Error("Lightning recovery contract argument differs.");
    return value;
  }
  const script={
    pkScript:lockup.pkScript,
    options:{
      refundLocktime:lockup.args.refundLocktime,
      preimageHash:arg(lockup.args.preimageHash,20),
      receiver:arg(lockup.args.receiver,32),
      sender:arg(lockup.args.sender,32),
      server:arg(lockup.keys.operatorKey,32),
    },
    unilateralClaim:()=>lockup.functionByName("unilateralClaim")!.tapLeafScript,
    unilateralRefundWithoutReceiver:()=>lockup.functionByName("unilateralRefundWithoutReceiver")!.tapLeafScript,
    payoutScript:hex(Uint8Array.of(0x51,0x20,...arg(lockup.args.receiverScript,32))),
  };
  const descriptor=rfqSignerOf(native)?.signingDescriptor,incoming=record.kind==="lightning_receive";
  const expectedAmount=Number(record.take.amount),fundAmount=Number(record.give.amount);
  const invoice=incoming?record.artifact?.kind==="invoice"?record.artifact.bolt11:undefined:
    record.route.take.instrument.kind==="invoice"?record.route.take.instrument.bolt11:undefined;
  if(!descriptor||!invoice||![expectedAmount,fundAmount].every(amount=>Number.isSafeInteger(amount)&&amount>=330)||expectedAmount>fundAmount||
    hex(script.pkScript)!==record.lockupPkScript||Number(script.options.refundLocktime)!==record.refundLocktime)
    throw new Error("Lightning Bitcoin recovery amount, signer or contract differs.");
  const facts=lightningInvoice(invoice);
  if(facts.paymentHash!==record.lock.hash||hex(ripemd160(unhex(facts.paymentHash)))!==hex(script.options.preimageHash))
    throw new Error("Lightning Bitcoin recovery invoice hash differs.");
  if(incoming){
    verifyReceiveInvoice({invoice,decode:lightningInvoice,paymentHash:facts.paymentHash,
      quote:{from_amount:fundAmount,valid_until:record.expiresAt} as Parameters<typeof verifyReceiveInvoice>[0]["quote"]});
    if(record.profile.expectedAmount!==expectedAmount||typeof record.profile.payoutAddress!=="string"||
      hex(ArkAddress.decode(record.profile.payoutAddress).pkScript)!==script.payoutScript||
      record.refundLocktime-record.expiresAt<MIN_CLAIM_WINDOW_SECONDS)
      throw new Error("Lightning Bitcoin recovery payout or claim window differs.");
  }else if(facts.amountSats!==expectedAmount)throw new Error("Lightning Bitcoin refund invoice amount differs.");
  return {id:record.id,script,descriptor,incoming,paymentHash:facts.paymentHash,expectedAmount,fundAmount,claim:incoming?rfqClaimSecretOf(native):undefined};
}
export function requireClaimWindow(record:CorridorSwapRecord,now=Date.now()) {
  if(record.refundLocktime*1000-now<CLAIM_MARGIN_SECONDS*1000)
    throw new Error("Lightning refund deadline is too close. Keep the saved exit package; no new preimage will be disclosed.");
}
export async function receiveKeys(wallet:Wallet,record:CorridorSwapRecord){
  const {script,descriptor,incoming,claim}=lightningExitTerms(record);
  if(!incoming)throw new Error("Lightning Bitcoin claim requires an incoming invoice.");
  const signer=await contractSigner(wallet,descriptor);
  if(!claim)throw new Error("Lightning claim secret is unavailable in this backup.");
  const preimage=await preimageForSwapRecord(wallet,claim);
  if(hex(await signer.xOnlyPublicKey())!==hex(script.options.receiver)||hex(script.options.server)!==hex(wallet.operatorPubkey)||
    hex(ripemd160(sha256(preimage)))!==hex(script.options.preimageHash)){
    preimage.fill(0);throw new Error("Lightning recovery is not bound to this wallet and platform.");
  }
  return {script,signer,preimage,identity:claimWithPreimageIdentity(signer,preimage)};
}
// Bitcoin execution needs no Wallet/Ark session. Authenticate the retained swap,
// HD owner and exact SDK leaf locally; btcd separately verifies its signatures.
// A saved signed sweep is NOT evidence that P was disclosed. Each first broadcast
// still checks the deadline; an already accepted sweep resumes by transaction ID.
export async function lightningExitPolicy(material:ExitMaterial,records:Map<string,{record:RecoveryRecord}>,identity:MnemonicIdentity){
  for(const [entity,{record}]of records){
    if(!entity.startsWith("rfq:"))continue;
    const value=record.payload as unknown as CorridorSwapRecord;
    if(value.family!=="rfq"||!["lightning_receive","lightning_send"].includes(value.kind))continue;
    const terms=lightningExitTerms(value),{script,incoming,descriptor}=terms;
    if(hex(script.pkScript)!==material.script)continue;
    if(entity!==`rfq:${value.id}`||material.kind!=="exit")throw new Error("Lightning Bitcoin recovery record binding differs.");
    const descriptors=await HDDescriptorProvider.create(identity,new InMemoryWalletRepository());
    if(!descriptors.isOurs(descriptor)||hex(deriveDescriptorLeafPubKey(descriptor))!==hex(incoming?script.options.receiver:script.options.sender))
      throw new Error("Lightning Bitcoin recovery signer is not owned by this phrase.");
    const sweep=readExitPackage(material).steps.find(step=>step.kind==="sweep");
    if(!sweep)throw new Error("Lightning Bitcoin recovery is missing its exact sweep.");
    const tx=Transaction.fromRaw(unhex(sweep.hex)),inputs=exitInputs(material);
    const leaf=incoming?script.unilateralClaim():script.unilateralRefundWithoutReceiver();
    if(tx.inputsLength!==inputs.length||material.claim&&(!incoming||material.claim!==value.id))throw new Error("Lightning Bitcoin claim input set differs.");
    for(const [i,expected]of inputs.entries()){
      const input=tx.getInput(i),witness=input.finalScriptWitness;
      if(`${hex(input.txid!)}:${input.index}`!==expected.outpoint||!witness||witness.length!==(incoming?4:3)||hex(witness.at(-2)!)!==hex(scriptFromTapLeafScript(leaf)))
        throw new Error("Lightning Bitcoin recovery changes its saved HTLC authorization.");
      if(incoming){
        const hash=sha256(witness[1]);
        if(hex(hash)!==terms.paymentHash||hex(ripemd160(hash))!==hex(script.options.preimageHash))
          throw new Error("Lightning Bitcoin recovery preimage differs.");
      }
    }
    if(!incoming&&material.value!==terms.fundAmount)throw new Error("Lightning Bitcoin refund amount differs.");
    return {kind:incoming?"claim" as const:"refund" as const,entity,expectedAmount:incoming?terms.expectedAmount:undefined,
      beforeBroadcast:(bitcoinTime?:number)=>{if(incoming){
        // Only the backed-up atomic claim may disclose P for partial inputs.
        if(material.value<terms.expectedAmount)
          throw new Error("Lightning Bitcoin claim needs the full expected lockup in this output. Keep all fragments for combined recovery before first disclosure.");
        requireClaimWindow(value);
        if(bitcoinTime!==undefined){
          if(!Number.isSafeInteger(bitcoinTime)||bitcoinTime<=0)throw new Error("Lightning Bitcoin median-time-past is unavailable.");
          requireClaimWindow(value,bitcoinTime);
        }
      }}};
  }
}

// SDK 0.5.0 prepares one sweep per VTXO. completeUnroll builds multiple inputs
// but drops HTLC extraWitness. This adapter uses public Transaction/estimator/
// signer APIs for one fixed input set; it does no selection, signing crypto or
// transport. Reuse the saved SDK leaves/witnesses; never rewrite those packages.
export async function prepareCombinedClaim(materials:ExitMaterial[],records:Map<string,{record:RecoveryRecord}>,identity:MnemonicIdentity,feeWallet:OnchainWallet,feeRate:number){
  if(materials.length<2||materials.length>100||!Number.isSafeInteger(feeRate)||feeRate<1)throw new Error("Lightning combined recovery needs 2–100 exact inputs and a fee estimate.");
  const ordered=[...materials].sort((a,b)=>a.outpoint.localeCompare(b.outpoint)),policies=[];
  for(const material of ordered){
    if(material.inputs||material.claim)throw new Error("Lightning combined recovery cannot combine another aggregate.");
    policies.push(await lightningExitPolicy(material,records,identity));
  }
  const policy=policies[0];
  if(policy?.kind!=="claim"||policies.some(value=>value?.entity!==policy.entity)||new Set(ordered.map(value=>value.outpoint)).size!==ordered.length)
    throw new Error("Lightning combined recovery needs distinct fragments of the same invoice.");
  const record=records.get(policy.entity)!.record.payload as unknown as CorridorSwapRecord,{script,descriptor,expectedAmount}=lightningExitTerms(record);
  const total=ordered.reduce((sum,value)=>sum+value.value,0);
  if(!Number.isSafeInteger(total)||total<expectedAmount)throw new Error("Lightning combined recovery is below the expected lockup amount.");
  requireClaimWindow(record);
  const transactions=new Map<string,Transaction>(),roots:Record<string,string>={};
  const tx=new Transaction({version:2}),estimator=TxWeightEstimator.create(),templates=[];
  for(const material of ordered){
    const pkg=readExitPackage(material),sweep=pkg.steps.find(step=>step.kind==="sweep")!;
    if(pkg.sweepAddress!==feeWallet.address)throw new Error("Lightning combined recovery destination differs.");
    mergeExitRoots(roots,material.roots);
    for(const step of pkg.steps)if(step.kind==="bump"){
      const previous=transactions.get(step.parentTxid);
      if(previous&&previous.hex!==step.parentHex)throw new Error("Conflicting Lightning ancestors.");
      transactions.set(step.parentTxid,Transaction.fromRaw(unhex(step.parentHex)));
    }
    const input=Transaction.fromRaw(unhex(sweep.hex)).getInput(0),witness=input.finalScriptWitness!;
    templates.push({sweep,witness});
    tx.addInput({txid:input.txid,index:input.index,sequence:input.sequence,sighashType:0,tapLeafScript:[script.unilateralClaim()],
      witnessUtxo:{script:script.pkScript,amount:BigInt(material.value)}});
    estimator.addTapscriptInput(64+1+witness[1].length,witness.at(-2)!.length+1,witness.at(-1)!.length);
  }
  if(transactions.size>512||Object.keys(roots).length>100)throw new Error("Lightning combined graph exceeds recovery bounds.");
  const fee=estimator.addOutputAddress(feeWallet.address,feeWallet.network).vsize().fee(BigInt(feeRate));
  if(BigInt(total)-fee<330n)throw new Error("Lightning combined sweep is below dust after its exact fee.");
  tx.addOutputAddress(feeWallet.address,BigInt(total)-fee,feeWallet.network);
  const descriptors=await HDDescriptorProvider.create(identity,new InMemoryWalletRepository());
  const signer=await resolveDescriptorSigner(descriptor,identity,descriptors),preimage=templates[0].witness[1].slice();
  let signed:Transaction;
  try{signed=finalizeExitTransaction(await claimWithPreimageIdentity(signer,preimage).sign(tx));}
  finally{preimage.fill(0);}
  if(Number(fee)<Math.ceil(signed.vsize*feeRate))throw new Error("Lightning combined claim fee estimate is insufficient.");
  const points=ordered.map(material=>{const [txid,vout]=material.outpoint.split(":");return {txid,vout:Number(vout)};});
  const graph=signedExitAncestors(points[0].txid,points[0].vout,transactions,roots,points.slice(1)),steps=graph.steps;
  steps.push({...templates[0].sweep,txid:signed.id,hex:signed.hex});
  const first=readExitPackage(ordered[0]),inputs=ordered.map(({outpoint,script,value})=>({outpoint,script,value}));
  const material:ExitMaterial={kind:"exit",outpoint:inputs[0].outpoint,script:ordered[0].script,value:total,inputs,claim:record.id,roots:graph.roots,
    package:serializeExitPackage({...first,feeRate,createdAt:Date.now(),vtxos:ordered.map(value=>{const {sweepFee:_,...input}=readExitPackage(value).vtxos[0];return input;}),steps,
      totals:{txCount:steps.length*2-1,totalFeeSats:Number(fee),fundingRequiredSats:0,recoveredSats:total-Number(fee)}})};
  // Verify the new complete closure once. Old terminal signatures are retained,
  // not reused, so re-verifying each individual sweep adds no authorization.
  await verifyExitGraph(material);return material;
}
// The SDK client owns observation, durable attempts and its polling cadence.
// Arket projects its current records; it keeps no duplicate swap registry.
type ReceivingConnection = Awaited<ReturnType<typeof import("./ark").connectArk>>;
// The SDK stores the signed funding transaction and checkpoints. Reuse them
// and the inputs' verified ancestry before asking an indexer for a fresh graph.
async function saveLightningRefund(wallet:Wallet,keys:WalletKeys,record:CorridorSwapRecord,current:()=>void) {
  const txid=record.fundingTxid;
  if(!txid||record.kind!=="lightning_send"||["settled","refunded","failed"].includes(record.state))return;
  const attempt=record.attempts?.find(a=>a.kind==="fund")?.transaction;
  if(attempt&&attempt.id!==txid)throw new Error("Lightning recovery funding transaction differs.");
  const coin={txid,vout:0,value:Number(record.give.amount),script:record.lockupPkScript};
  const destination=(await OnchainWallet.create(wallet.identity,CHAIN.sdk,wallet.onchainProvider)).address;
  if(await savedOwnedExit(keys.accountID,keys.recovery,coin,destination))return;
  const {script,descriptor}=lightningExitTerms(record);
  const identity=await contractSigner(wallet,descriptor);
  if(hex(await identity.xOnlyPublicKey())!==hex(script.options.sender)||hex(wallet.operatorPubkey)!==hex(script.options.server))
    throw new Error("Lightning refund signer or operator differs.");
  const finalArkTx=attempt?.response?.finalArkTx,checkpoints=attempt?.finalCheckpointTxs;
  const covered=attempt&&finalArkTx&&checkpoints
    ?await requireExitCoverage(keys.accountID,keys.recovery,attempt,destination).catch(()=>undefined):undefined;
  current();
  const reader=exitCollectionReader(bitcoinExitProvider,()=>{current();return true;});
  const {transactions,roots}=covered&&finalArkTx&&checkpoints
    ?fundingAncestors(covered,checkpoints,finalArkTx)
    :await captureExitAncestors(wallet,coin,reader);
  current();
  const material=await prepareSavedOwnedExit(wallet,coin,transactions,roots,destination,{identity,params:record.lockupParams!});
  if(covered)await verifyExitGraph(material);
  else await verifyExitMaterial(material,undefined,reader);
  current();
  await queueRecovery(keys.accountID,keys.recovery,`exit:${material.outpoint}`,material,false,current);
}
type LightningProgressIssue="provider"|"restored"|"attempt_missing"|"record_changed";
// One display projection for live updates and lazy receipt inspection. Reading
// a saved record never resumes the manager or grants financial authority.
export function lightningView(record:CorridorSwapRecord,issue?:LightningProgressIssue):Pick<WalletState,"lightning"|"lightningSend">{
  const attemptStatus=lightningAttemptStatus(record);
  const recoveryIssue=lightningRecordIssue(record)??(
    issue==="attempt_missing"||issue==="record_changed"?issue:undefined);
  const uncertain=attemptStatus==="submitted"||!!recoveryIssue;
  const terminal=["settled","refunded","failed"].includes(record.state);
  const paused=!!recoveryIssue||terminal&&!!attemptStatus||issue!==undefined&&(uncertain||issue==="provider");
  if(record.kind==="lightning_receive"){
    const instrument=record.route.give.instrument;
    const invoice=record.artifact?.kind==="invoice"?record.artifact.bolt11:instrument.kind==="invoice"?instrument.bolt11:undefined;
    if(!invoice)return {};
    const receive={id:record.id,invoice,payAmount:Number(record.give.amount),expectedAmount:Number(record.take.amount),
      expiresAt:instrument.kind==="invoice"?instrument.expiresAt:record.expiresAt,params:record.lockupParams??{}};
    const phase=paused?"paused":record.state==="settled"?"ready":terminal?"expired":
      record.state==="claimable"||record.state==="claimed"?"claiming":"waiting";
    let error:string|undefined;
    if(phase==="paused"){
      if(recoveryIssue==="attempt_missing")error="This backup has the invoice but is missing its payment records. Use the original device or a newer wallet backup.";
      else if(recoveryIssue==="record_changed")error="The saved payment records do not agree. Keep the original copies. Arket cannot restart this invoice.";
      else if(uncertain)error="The provider has not confirmed this payment yet. Its funds stay reserved. Other available funds can still be spent.";
      else error="Lightning could not continue. Your invoice is saved. Try again when connected.";
    }
    return {lightning:{id:receive.id,phase,error,recoveryIssue:phase==="paused"?recoveryIssue:undefined,
      stage:phase==="ready"?"Your Lightning payment is ready to spend":phase==="paused"?"Waiting for confirmation of your Lightning funds":
        phase==="claiming"?"Payment received. Waiting for your Ark funds.":phase==="expired"?"This invoice is no longer payable":"Waiting for Lightning payment",
      invoice:receive.invoice,payAmount:receive.payAmount,expectedAmount:receive.expectedAmount,
      expiresAt:receive.expiresAt,refundAt:record.refundLocktime}};
  }
  const instrument=record.route.take.instrument;
  if(instrument.kind!=="invoice")return {};
  const send={id:record.id,invoice:instrument.bolt11,amount:Number(record.take.amount),fundAmount:Number(record.give.amount),validUntil:record.expiresAt,
    params:record.lockupParams??{}};
  const result=record.state==="settled"?"paid":record.state==="refunded"?"refunded":undefined;
  const phase=paused?"paused":result??(record.refundTxid?"refunding":record.fundingTxid?"waiting":send.validUntil*1000<=Date.now()?"expired":"review");
  let stage:string;
  if(phase==="paid")stage="Lightning payment complete";
  else if(phase==="refunded")stage="Your refund is ready to spend";
  else if(phase==="review")stage="Review your Lightning payment";
  else if(phase==="paused")stage=uncertain?"Waiting for Lightning payment confirmation":attemptStatus==="prepared"?"Your approval is saved. Payment has not been sent.":"Payment was not submitted";
  else if(phase==="expired")stage="The quote expired. This payment will not be sent.";
  else if(phase==="refunding")stage="Confirming your refund";
  else stage="Waiting for Lightning payment confirmation";
  let error:string|undefined;
  if(phase==="paused"){
    if(recoveryIssue==="attempt_missing")error="This backup is missing the payment records. Use the original device or a newer wallet backup.";
    else if(recoveryIssue==="record_changed")error="Saved payment records conflict. The original inputs remain reserved.";
    else if(uncertain)error="Your payment record is saved. Check whether it completed before sending a replacement.";
    else if(attemptStatus==="prepared")error="Your approval is saved. This payment has not been sent. Continue it when connected.";
    else error="The payment was not sent. Your quote is saved. Try again when connected.";
  }
  return {lightningSend:{id:send.id,invoice:send.invoice,amount:send.amount,fundAmount:send.fundAmount,
    validUntil:send.validUntil,refundAt:record.refundLocktime,funding:record.fundingTxid,
    saved:true,attemptStatus,phase,stage,error,recoveryIssue:phase==="paused"?recoveryIssue:undefined}};
}
export type ReceivingOptions = {
  keys:WalletKeys;connection:()=>ReceivingConnection|undefined;connect:()=>Promise<unknown>;
  view:()=>WalletState;publish:(state:WalletState)=>void;busy:()=>boolean;
  refresh:()=>Promise<unknown>|undefined;wakeOutbox:()=>void;
  settled?:()=>void;
  activityChanged?:(id:string)=>boolean;
};
export class ReceivingSession {
  private client?:SwapClient;
  private subscription?:()=>void;
  private work?:Promise<void>;
  private quote?:Quote;
  private backupRequests=new Set<string>();
  private backupWork?:Promise<void>;
  private receiverCheck?:AbortController;
  private readonly receiverLifetime=new AbortController();
  private closed=false;
  constructor(private readonly options:ReceivingOptions){}
  get pending(){return this.work;}
  private get state(){return this.options.view();}
  private set state(value:WalletState){
    if(this.closed)return;
    const previous=this.state;
    const changed=JSON.stringify(value.lightning)!==JSON.stringify(previous.lightning)||JSON.stringify(value.lightningSend)!==JSON.stringify(previous.lightningSend);
    if(!changed&&value.activityRevision===previous.activityRevision)return;
    this.options.publish(changed&&value.activityRevision===previous.activityRevision?
      {...value,activityRevision:(previous.activityRevision??0)+1}:value);
  }
  private current(connection=this.options.connection()){
    if(this.closed||connection!==this.options.connection())throw new Error("Wallet session changed.");
  }
  close(){
    this.receiverLifetime.abort();
    this.receiverCheck?.abort();
    this.closed=true;this.subscription?.();this.backupRequests.clear();this.quote=undefined;
    void this.client?.[Symbol.asyncDispose]();this.client=undefined;
  }
  backup(id:string):Promise<void>{
    if(this.closed||!this.options.connection())return Promise.resolve();
    this.backupRequests.add(id);
    return this.flushBackups().catch(()=>{}).finally(()=>{
      if(!this.closed)this.options.wakeOutbox();
    });
  }
  // The recovery outbox owns retry timing even when the first local enqueue
  // failed. A fresh hint during a read remains dirty for the following pass.
  flushBackups():Promise<void>{
    if(this.backupWork)return this.backupWork;
    const connection=this.options.connection();
    if(this.closed||!connection||!this.backupRequests.size)return Promise.resolve();
    const work=(async()=>{
      while(this.backupRequests.size){
        const next=this.backupRequests.values().next().value!;this.backupRequests.delete(next);
        try{
          const stored=await connection.swaps.getSwapRecord(next);this.current(connection);
          if(!stored)throw new Error("Saved Lightning backup record is unavailable.");
          await queueRecovery(this.options.keys.accountID,this.options.keys.recovery,`rfq:${next}`,{...stored},false,()=>this.current(connection));
          if(stored.family==="rfq")await saveLightningRefund(connection.wallet,this.options.keys,stored,()=>this.current(connection));
        }catch(error){
          if(!this.closed)this.backupRequests.add(next);
          throw error;
        }
        this.current(connection);
      }
    })().finally(()=>{if(this.backupWork===work)this.backupWork=undefined;});
    this.backupWork=work;return work;
  }
  receivingHint(){
    if(this.closed||!this.options.connection()||this.state.marketRecoveryRequired||this.work||this.client)return;
    const connection=this.options.connection()!,thisSession=this;
    const sdkWallet=new Proxy(connection.wallet,{get(target,name){
      if(name==="getBalance")return ()=>arkBalanceView(target).getBalance();
      if(name==="onchainProvider")return {...target.onchainProvider,getChainTip:connection.refundMaturity.getChainTip};
      const value=Reflect.get(target,name,target);
      // The public SDK has no idle subscription. Observe its effect promises,
      // after the SDK releases its lock, without another queue or polling loop.
      if(["withTransactionLock","resumeOffchainAttempt","send"].includes(String(name)))
        return (...args:unknown[])=>value.apply(target,args).finally(()=>{
          if(!thisSession.closed&&connection===thisSession.options.connection())thisSession.options.settled?.();
        });
      return typeof value==="function"?value.bind(target):value;
    }});
    const client=createSwapClient({wallet:sdkWallet,repository:connection.swaps,restoreFamilies:["rfq"],
      discovery:NETWORK==="mainnet"?{network:"bitcoin",localCards:[{network:"bitcoin",card:mainnetSolver}]}:{network:"mutinynet"},policy:{drive:"manual"},corridors:{lightning:{decode:lightningInvoice}}});
    this.client=client;
    this.subscription=client.onUpdate(update=>{
      if(this.client===client)void this.changed(update.swap.id.slice(4),update).catch(()=>{});
    });
    this.work=(async()=>{
      await client.ready;this.current(connection);
      if(this.state.marketRecoveryRequired)throw new Error("Restore saved trade reservations before payment effects.");
      await client.start();this.current(connection);
    })().catch(()=>{
      if(this.client===client){this.subscription?.();this.client=undefined;void client[Symbol.asyncDispose]();}
    }).finally(()=>{this.work=undefined;});
  }
  private async ready(){
    this.current();
    if(!this.options.connection())await this.options.connect();
    this.current();
    if(this.state.marketRecoveryRequired)throw new FinancialPending("Saved trades must be restored before creating invoices or sending. Retry account recovery; your funds remain visible.");
    if(!this.client)this.receivingHint();
    await this.work;this.current();
    if(!this.client)throw new WalletRefusal("Lightning is unavailable on this connection.");
    return this.client;
  }
  async details(id:string){
    const connection=this.options.connection();this.current(connection);
    if(!connection)throw new WalletRefusal("Connect your wallet to view this receipt.");
    const record=await connection.swaps.getSwapRecord(id);this.current(connection);
    if(!record||record.id!==id||record.family!=="rfq"||!["lightning_receive","lightning_send"].includes(record.kind))
      throw new WalletRefusal("The saved Lightning record is unavailable. Use the original device or its wallet backup.");
    const selected=record.kind==="lightning_receive"?this.state.lightning:this.state.lightningSend;
    if(selected?.id===id&&!record.recovery&&!["settled","refunded","failed"].includes(record.state))
      return record.kind==="lightning_receive"?{lightning:this.state.lightning}:{lightningSend:this.state.lightningSend};
    return lightningView(record,"restored");
  }
  private async changed(id:string,update?:SwapUpdate,issue:LightningProgressIssue="restored"){
    const connection=this.options.connection(),client=this.client;
    if(!connection||this.closed)return;
    const stored=await connection.swaps.getSwapRecord(id);this.current(connection);
    if(client!==this.client||stored?.family!=="rfq")return;
    const historyChanged=this.options.activityChanged?.(id);
    const view=lightningView(update?.detail.family==="rfq"&&! ["settled","refunded","failed"].includes(stored.state)?{...stored,state:update.detail.state}:stored,
      update?update.outcome==="needs_recovery"?"provider":undefined:issue);
    const fundingInProgress=update?.outcome==="funding" || this.state.lightningSend?.id===id&&
      this.state.lightningSend.phase==="funding"&&view.lightningSend?.phase==="review";
    if(fundingInProgress && view.lightningSend && !view.lightningSend.recoveryIssue)
      view.lightningSend={...view.lightningSend,phase:"funding",stage:"Sending your approved Lightning payment"};
    const next={...this.state};
    if(view.lightning){
      const previous=next.lightning;
      if(previous?.id===id || !previous)
        next.lightning=view.lightning;
    }
    if(view.lightningSend){
      const previous=next.lightningSend,complete=["paid","refunded","expired"];
      const incomingComplete=complete.includes(view.lightningSend.phase);
      if(previous?.id===id || !previous?.id&&previous?.phase!=="quoting"&&(!previous||!incomingComplete) ||
        complete.includes(previous?.phase??"")&&!incomingComplete)next.lightningSend=previous?.id===id?{...view.lightningSend,target:previous.target}:view.lightningSend;
    }
    const reservationChanged=next.lightningSend?.attemptStatus!==this.state.lightningSend?.attemptStatus;
    this.state=historyChanged?{...next,activityRevision:(next.activityRevision??0)+1}:next;
    if(reservationChanged||["claimed","settled","refunded"].includes(stored.state))void this.options.refresh()?.catch(()=>{});
    void this.backup(id);
  }
  async restore(heads:Map<string,RecoveryHead>){
    const connection=this.options.connection();this.current(connection);
    if(!connection)return;
    if(this.client){this.subscription?.();await this.client[Symbol.asyncDispose]();this.client=undefined;this.current(connection);}
    for(const [entity,{record}]of heads)if(entity.startsWith("rfq:")){
      const value=record.payload as unknown as SwapRecord;
      if(entity!==`rfq:${value.id}`)throw new WalletRefusal("Saved swap binding differs.");
      await restoreSwapRecord(connection.swaps,value);this.current(connection);
      if(this.options.activityChanged?.(value.id))this.state={...this.state,activityRevision:(this.state.activityRevision??0)+1};
    }
    this.receivingHint();await this.work;this.current(connection);
  }
  async receive(command:Extract<WalletCommand,{method:"receiveLightning"}>){
    if(command.id===undefined){
      if(command.amount===undefined&&!command.reusable)return;
      if(!this.options.connection())await this.options.connect();
      const connection=this.options.connection();
      this.current(connection);
      if(this.state.marketRecoveryRequired)throw new FinancialPending("Retry account recovery before creating an invoice.");
      if(!connection||!this.state.lightningEnabled)
        throw new WalletRefusal("Connect your wallet and complete account recovery before creating an invoice.");
      if(command.reusable){
        const {receiverLnurl}=await import("./lnurl-receiver");
        const value=await receiverLnurl(connection.wallet,AbortSignal.any([this.receiverLifetime.signal,AbortSignal.timeout(30000)]));
        this.current(connection);
        return value;
      }
      const amount=paymentAmount(command.amount!);
      if(this.state.lightning?.phase==="creating")throw new WalletRefusal("An invoice is already being created.");
      this.receiverCheck?.abort();
      const check=this.receiverCheck=new AbortController();
      this.state={...this.state,lightning:{phase:"creating",stage:"Requesting your Arkade Money invoice"}};
      try{
        const {createReceiverInvoice}=await import("./lnurl-receiver");
        const receipt=await createReceiverInvoice(connection.wallet,amount,check.signal);
        this.current(connection);
        this.state={...this.state,lightning:{id:receipt.id,invoice:receipt.invoice,payAmount:amount,expectedAmount:receipt.expectedAmount,
          expiresAt:receipt.expiresAt,lnurl:true,phase:"waiting",stage:"Waiting for Lightning payment"}};
        if(receipt.verify)void receipt.verify().then(result=>{
          if(result.kind!=="bolt11"||!result.settled||check.signal.aborted)return;
          this.current(connection);
          const selected=this.state.lightning;
          if(selected?.id!==receipt.id)return;
          this.state={...this.state,lightning:{...selected,phase:"ready",stage:"Lightning invoice paid. Check your wallet balance for the Ark funds."}};
          void this.options.refresh()?.catch(()=>{});
        }).catch(()=>{
          if(check.signal.aborted||connection!==this.options.connection())return;
          const selected=this.state.lightning;
          if(selected?.id===receipt.id&&selected.phase==="waiting"&&receipt.expiresAt*1000>Date.now())
            this.state={...this.state,lightning:{...selected,warning:"Payment status is unavailable. Check incoming Ark funds in wallet activity."}};
        });
        return receipt.id;
      }catch(error){
        this.current(connection);
        this.state={...this.state,lightning:{phase:"paused",stage:"Invoice unavailable",error:error instanceof WalletRefusal?error.message:"Arkade Money could not issue an invoice for this wallet. Try again."}};
        return;
      }
    }
    const client=await this.ready(),connection=this.options.connection()!;this.current(connection);
    if(!this.state.lightningEnabled)throw new WalletRefusal("Lightning receiving is unavailable on this connection.");
    if(command.amount!==undefined)throw new WalletRefusal("Continue the saved invoice without changing its amount.");
    const record=await connection.swaps.getSwapRecord(command.id);this.current(connection);
    if(record?.family!=="rfq"||record.kind!=="lightning_receive")throw new WalletRefusal("Saved invoice unavailable.");
    await client.stop();this.current(connection);await client.start();
  }
  async send(command:Extract<WalletCommand,{method:"quoteLightning"|"payLightning"}>){
    const client=await this.ready(),connection=this.options.connection()!;this.current(connection);
    if(!this.state.lightningEnabled)throw new WalletRefusal("Lightning sending is unavailable on this connection.");
    if(this.options.busy())throw new WalletRefusal("Another wallet operation is finishing. Your payment details are retained.");
    if(command.method==="payLightning"){
      let quote=this.quote;
      if(quote?.id!==command.id){
        const record=await connection.swaps.getSwapRecord(command.id);this.current(connection);
        if(record?.family!=="rfq"||record.kind!=="lightning_send")throw new WalletRefusal("Review this Lightning invoice again.");
        if(record.attempts?.length||record.recovery||record.fundingTxid){
          await client.stop();this.current(connection);await client.start();return;
        }
        // Accept persisted consent using the SDK's own public projection. No
        // new RFQ or replacement terms; this local record predates any attempt.
        const saved=(await client.swaps({family:"rfq"})).find(swap=>swap.id===`rfq:${command.id}`);this.current(connection);
        if(!saved)throw new WalletRefusal("The saved quote is unavailable. Review the invoice again.");
        quote={...saved,id:record.id};
      }
      const approved=this.state.lightningSend;
      if(approved?.id!==quote.id||quote.route.take.instrument.kind!=="invoice"||approved.invoice!==quote.route.take.instrument.bolt11||
        BigInt(approved.fundAmount!)!==quote.give.amount||BigInt(approved.amount!)!==quote.take.amount||
        quote.fee.asset!==quote.give.asset||quote.fee.amount!==quote.give.amount-quote.take.amount)
        throw new WalletRefusal("The payment terms changed. Review the invoice and fee again.");
      this.state={...this.state,lightningSend:{...approved,phase:"funding",stage:"Sending your approved Lightning payment"}};
      try{await client.accept(quote);this.current(connection);}
      catch{
        this.current(connection);const record=await connection.swaps.getSwapRecord(quote.id);this.current(connection);
        if(record)await this.changed(quote.id,undefined,"provider");
        else this.state={...this.state,lightningSend:{...approved,phase:"paused",stage:"Payment was not submitted",error:"Your quote is saved. Check its expiry before trying again."}};
      }
      return;
    }
    const invoice=command.invoice.trim();
    const previous=this.state.lightningSend;
    if(previous?.id&&previous.invoice===invoice){
      if(previous.saved||previous.funding||previous.attemptStatus||previous.recoveryIssue)
        throw new FinancialPending("Continue the saved Lightning payment. A new quote cannot replace an accepted operation.");
      const accepted=await connection.swaps.getSwapRecord(previous.id);this.current(connection);
      if(accepted)throw new FinancialPending("Continue the saved Lightning payment. A new quote cannot replace an accepted operation.");
    }
    let facts;
    try{facts=lightningInvoice(invoice);}catch{
      this.state={...this.state,lightningSend:{target:command.target,invoice,phase:"paused",stage:"Payment was not submitted",error:"Check the invoice's network and whole-sat amount. Ask for a new invoice if needed."}};return;
    }
    if(facts.expiresAt*1000<=Date.now()){
      this.state={...this.state,lightningSend:{target:command.target,invoice,phase:"paused",stage:"Payment was not submitted",error:"This invoice has expired. Ask for a new invoice."}};return;
    }
    // accept() persists the RFQ. Another receipt may be selected after reload.
    let after:string|undefined;
    do{
      const page=await connection.swaps.getSwapRecordsPage({limit:100,after});
      this.current(connection);
      const accepted=page.items.some(record=>record.family==="rfq" && record.kind==="lightning_send" &&
        record.route.take.instrument.kind==="invoice" && record.route.take.instrument.paymentHash===facts.paymentHash);
      if(accepted)throw new FinancialPending("This invoice already has a saved payment. Check its outcome in Activity.");
      after=page.nextCursor;
    }while(after);
    this.state={...this.state,lightningSend:{target:command.target,invoice,phase:"quoting",stage:"Checking the invoice and fee"}};
    try{
      const quote=await client.quote({to:invoice});this.current(connection);
      if(quote.route.take.corridor!=="lightning"||quote.route.take.instrument.kind!=="invoice"||quote.route.take.instrument.bolt11!==invoice||quote.route.give.corridor!=="arkade")
        throw new QuoteVerificationFailed("pair");
      this.quote=quote;
      this.state={...this.state,lightningSend:{target:command.target,id:quote.id,invoice,amount:Number(quote.take.amount),fundAmount:Number(quote.give.amount),
        validUntil:quote.expiresAt,refundAt:quote.refundLocktime,phase:"review",stage:"Review your Lightning payment"}};
    }catch(error){
      this.current(connection);this.quote=undefined;
      const failure=lightningQuoteError(error);
      this.state={...this.state,lightningSend:{target:command.target,invoice,phase:"paused",stage:"Payment was not submitted",error:failure.error,diagnostic:failure.detail}};
    }
  }
}
