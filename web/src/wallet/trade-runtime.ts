import {tradeFees} from "./trade-fees";
import {tradeBitcoinAddress} from "./bitcoin-award";
import {prefetchReleaseInputs} from "./payment";
import {verifyActorMessage} from "../trade/signatures";
import type {TradeActionRequest} from "./types";
import type {components} from "../api.gen";
import {coordinator,ServiceError,type ServiceOperation,type ServiceResponse,type SavedServiceAttempt,type ServiceAccess} from "../service";
import {inactiveDraft,satsForFiat,validContractDescription,type OfferTerms} from "../trade/catalog";
import {automaticPairingLimit,depositSats,saleReserveIssue,spendableSaleSats,validEconomics} from "../trade/terms";
import {deferredSales} from "./deferred-sale";
import {verifyRate} from "../trade/rates";
import {makerFundingPolicy} from "../trade/payment-timing";
import {isWalletContract,canRecoverOnchain,canSpendOffchain,collectContracts,Estimator,toOffchainInputFeeParams,VtxoScript} from "@arkade-os/sdk";
import {walletContractSigner} from "./contract-signing";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR,NETWORK,POLICY,TradeValidationError,hex,sats,sessionActorBytes,type Trade,type Receipt} from "../protocol";
import {CHAIN} from "../deployment";
import {escrowScript} from "./contracts";
import {
  binding,
  clearTradeScripts,
  renewalLocks,
  fundingClosurePlan,
  chatCommitment,
  chatTranscriptDigest,
  details,
  tradeMembershipRequired,
  escrowRenewalPolicy,
  lockValue,
  escrowLockHistory, originalDisputeLocks, releaseApproval, renewedReleaseDigest, sameReleaseAfterRenewalApproval, verifyRenewedRelease,
  pairingEvidence,pairingLocks,
  participant,
  payoutExecutor,
  payoutTemplate,
  rolloverTemplate,
  roleOf,
  rulingConsent,
  rulingDigest,
  rulingSigner,
  sameSignedRuling,
  rulingUsesBitcoin,
  selectTradeAmount,
  settlementPlan,
  takeAccountBinding,
  takeReturnTemplate,jointRefundTemplate,jointMakerBond,
  tradeCommandBytes,tradeCommandPayload,verifiedTraderCommandBytes,
  tradeCommandSlot,
  validatePayoutBundle,
  verifyDispute,
  verifyPayoutPreparation,
  verifyRefundConsent,
  verifyReleaseConsent,
  verifyRuling,
  verifyTradeConsent,
  type Payout,
  type DisputeRefresh,
  type EscrowRenewalSponsor,
  type SignedTradeCommand,
  type TradeCommand,
  type TradeInput,
  type TradeDetails,
  type LockedOutput,
  type TradeMember,
} from "../trade/model";
import {canCancelEarly,canCloseMakerTimeout,disputeWindowOpen,jointPaymentReady,offlineBuyerPaired,ESCROW_RENEWAL_WINDOW_MS,escrowSigner as escrowOperator,rotationTarget,currentEscrowRenewal,needsEscrowRenewal,needsFreshApproval,needsRenewedPayout,sameEscrowLocks,sameReviewTerms,sameSignedFields,sellerChatRestriction} from "../trade/lifecycle";
import {followUpFor,pairingStep} from "../trade/follow-up";
import {psbtString, financialPSBT, parseSubmit, withholdCheckpoints} from "./psbt";
import {read,writeCommand,writeCommandRefusal,type CommandRefusal,writeMember,pendingCommands,commandReceipts,exclusive} from "../trade/storage";
import {signTrade,tradeActor,tradeChatPublicKey,type WalletKeys} from "./keys";
import type {StandingOwner} from "./standing-store";
import {StandingClosurePending,type StandingWindowEnvelope,type StandingWindowState,type WindowStatus} from "./standing-window";
import {
  decryptTradeMessage,
  encryptTradeMessage,
  escrowSigner,
  installTradeMember,
  newTradeMember,
  prepareBuyerApproval,
  recoverRecipientPayouts,
  signDisputeRefresh,
  verifySignerMigration,
  signPayout,
  signTakePermissions,
  tradeConversationKey,
  tradeMembers
} from "./trade";
import {closedTrade,tradeProgressText} from "../trade/view";
import {contributionLocks, finalizationObserved, indexedSubmission, FundingAdmissionRefused, type FinancialOperation, type SubmitRecord, type FinancialJournal} from "./financial";
import {makerDeposit,savedMakerDeposit,verifyDepositReceipt} from "./maker-deposit";
import {queueRecovery,recoveryRecord,saveRecovery,measured,localRecovery,sameRecoveryValue} from "./recovery-store";
import {coordinatorRecovery,findStandingCheckpoint,openCoordinatorRecovery,takeStatusRequest,verifyCoordinatorReceipt} from "./coordinator-recovery";
import {matchingTakeTerms,retainMatchReceipt,takeDecisions,verifyMatchReceipt,type TakeDecision} from "./match-receipts";
import {discoverMatch,pendingTakeFor,savedTake,type SavedTake} from "./pending-takes";
import type {RecoveryOutbox} from "./recovery-outbox";
import {listingPolicyIssue} from "../trade/offer-limits";
import {walletNetwork,onchainAddress,observeArkFinalization,type connectArk} from "./ark";
import {serviceTiming} from "./timings";
import {offerAvailability} from "./command-admission";
import {checkInstructions,instructionsReady,type paymentInstructions} from "./payment-instructions";
import {FinancialBusy,FinancialPending,PairingObservationPending,PublishRefusal,WalletRefusal,type TradeProgress,type TradeProgressIntent,type WalletReply} from "./types";
import {encryptEvidence} from "./dispute";
import {WriterSession,type TradeWriterMode,type ReservationAuthorization,type FinalizationAuthorization} from "./writer";
import {reservationEntity} from "./escrow-reservations";
import {pairingTree} from "./offline-pairing-contract";
import {observeSale,retireSale,type SaleObservation} from "./sale-reserve";
import {recoveryDigest,decodeRecovery,recoveryBundle,type RecoveryBundle} from "./recovery";

type PayoutResult={prepared?:Trade;complete?:()=>Promise<Trade>};
export type SavedCommand={transport?:SavedServiceAttempt;id:string;signed:SignedTradeCommand;status:"pending"|"done"|"rejected";receipt?:Receipt;inputsRefused?:true;saleInputRefused?:true;takeRefresh?:DisputeRefresh};

function retryableOfferRequest(action:TradeCommand["action"]){
  return action==="funding"||action==="publish"||offerAvailability(action);
}

export function availabilityHint(saved:SavedCommand){
  const command=saved.signed.command;
  if(saved.status==="pending"&&offerAvailability(command.action))
    return {id:command.trade_id,action:command.action,revision:command.expected_revision};
}

// A single trade read and a retry under the offer lock must find the same
// command, even if the coordinator has advanced past its expected revision.
export async function pendingOfferChange(trade:string,actor:string){
  for await(const saved of pendingCommands<SavedCommand>({trade,actor})){
    const hint=availabilityHint(saved);
    if(hint)return {saved,hint};
  }
}

// A finalization can carry both commands without a standalone transport.
// A later exact completion retry can have its own transport as well.
function payoutPhase(saved:SavedCommand){
  const {action}=saved.signed.command;
  if(action==="prepared"||action==="complete")return action;
}
export function needsTradeDetails(saved:SavedCommand){
  // A restored reservation or standing claim can wait for its own retry
  // owner. Local attempts still need authenticated trade details.
  return !!saved.transport||!saved.signed.recovery||
    !["pair_bond","renew_escrow","standing"].includes(saved.signed.command.action);
}
class SavedChatRefusal extends Error {}
// Only a coordinator response whose disposition has committed locally can
// authorize a retry at another revision or end receipt recovery.
class SavedCommandRefusal extends ServiceError {}
function commandConflict<C extends string>(error:unknown,code:C):error is SavedCommandRefusal & {status:409;code:C}{
  return error instanceof SavedCommandRefusal&&error.status===409&&error.code===code;
}
function tradeChanged({status,code}:Pick<ServiceError,"status"|"code">){
  return (status===409||status===400)&&["revision_changed","trade_state","trade_terms"].includes(code);
}
// Funding and trade records can arrive in different orders during restore.
// Use the verified participant's payout address and generation-specific key.
async function memberForTerms(keys:WalletKeys,member:TradeMember,trade:Trade,d:TradeDetails){
  const participant=member.actor===trade.maker?d.maker:member.actor===trade.taker?d.taker:undefined;
  if(!participant||member.protocol!=="arket.market.v1"||member.id!==trade.id||
    member.coordinator?.authority!==d.arbiter||member.coordinator.network!==NETWORK||member.address!==participant.address)
    throw new Error(tradeMembershipRequired);
  const current={...member,generation:d.generation};
  const {signer,raw}=escrowSigner(keys,current);
  try{
    if(hex(await signer.xOnlyPublicKey())!==participant.key)throw new Error("Financial deposit key differs from this wallet.");
    return current;
  }finally{raw.fill(0);}
}
const recoveryActions=new Set<TradeCommand["action"]>(["draft","match","pair_bond","publish","funding","payout","replace_payout","release","withdraw","cancel_early","return_cancelled","cancel","refund","prepared","accept_ruling","standing","bitcoin"]);
const approvalReceiptActions=new Set<TradeCommand["action"]>(["paid","replace_payout","release","withdraw","cancel","decline","retract","refund","dispute","renew_escrow","accept_ruling"]);
// Exact signed command/receipt transport for the current trade session.
function commandEnvelope(keys:WalletKeys,member:TradeMember,command:TradeCommand,bundle:RecoveryBundle){
  return coordinatorRecovery(keys,walletNetwork.arbiter,{trade_id:member.id,generation:member.generation,
    operation_id:command.command_id,phase:command.action,request_digest:hex(sha256(tradeCommandBytes(command)))},bundle);
}

// The submission is already in the authenticated archive. The preparation
// can commit before the finalization does, so it still carries that full phase.
type ArchivedPayout={submitEvent:string;final:RecoveryBundle};
type CommandOptions={
  guard?:()=>void;
  access?:()=>Promise<ServiceAccess>;
  onReceipt?:(trade:Trade,approval?:TradeCommand["action"])=>void;
  onPairing?:(trade:Trade,terms:TradeDetails)=>Promise<void>;
  standingCheckpoint?:()=>Promise<StandingWindowState>;
  journal?:FinancialJournal;
  wallet?:Session["connection"]["wallet"];
};

export function tradeCommands(keys:WalletKeys,sessionActor:string,{
  guard=()=>{},access=coordinator,onReceipt,onPairing,standingCheckpoint,journal,wallet,
}:CommandOptions={}){
  const fees=tradeFees(journal);
  const verifiedPairings=new Set<string>();
  function verifyTerms(trade:Trade,d=details(trade)){
    fees.check(trade.id,d);
    verifyTradeConsent(trade,d,wallet&&{wallet,operator:walletNetwork.signer.slice(2),arbiter:walletNetwork.arbiter,feeAddress:walletNetwork.feeAddress,delay:CHAIN.exitDelay,verifiedPairings});
    return d;
  }
  async function request(operation:ServiceOperation,payload:unknown,lifetime?:AbortSignal){
    guard();const started=performance.now(),channel=await access();guard();
    const response=await measured(keys.accountID,"service","service read "+operation,()=>operation==="trade"||operation==="chat"?
      channel.read(operation,payload,()=>grant((payload as {id:string}).id),guard):channel.once(operation,payload,lifetime,guard));
    guard();serviceTiming(response,performance.now()-started);
    return response;
  }
  async function resultOf<T>(response:ServiceResponse,saved?:SavedCommand):Promise<T>{
    const result=JSON.parse(response.payload);
    if(response.status>=400){
      const code=result?.code??"unavailable",message="Financial trade: "+(result?.message??"platform is unavailable; the exact operation is retained.");
      // A signed temporary refusal is cached under this request ID. Retain
      // the signed offer command and check its receipt before a fresh attempt.
      // Lost replies and failed receipt lookups keep their original attempt.
      if(saved&&response.operation==="command"&&response.status===503&&result?.code==="unavailable"&&
        retryableOfferRequest(saved.signed.command.action))
        await writeCommandRefusal(saved,{status:"pending",transport:undefined},guard);
      if(saved&&await retainRefusal(saved,{status:response.status,code}))
        throw new SavedCommandRefusal(response.status,code,message);
      throw new ServiceError(response.status,code,message);
    }
    if(saved?.signed.recovery)verifyCoordinatorReceipt(saved.signed.recovery,response.recovery??null);
    if((response.operation==="trade"||response.operation==="listing")&&result?.details)fees.observe(result);
    return (response.status===204?undefined:result) as T;
  }
  async function call<T>(operation:ServiceOperation,payload:unknown={},lifetime?:AbortSignal):Promise<T>{
    return resultOf<T>(await request(operation,payload,lifetime));
  }
  async function grant(id:string,attach?:Parameters<ServiceAccess["grant"]>[3]){
    const channel=await access();guard();const actor=tradeActor(keys,id);
    await channel.grant(actor,nonce=>signTrade(sessionActorBytes(nonce,sessionActor,actor),keys,id),guard,attach);
    guard();
  }
  async function saveCommand(trade:Trade,action:TradeCommand["action"],payload:unknown,packed:string,slot:string,
    options?:{onCreated?:()=>void;archived?:ArchivedPayout}):Promise<SavedCommand>{
    const {onCreated,archived}=options??{};
    let saved=await read<SavedCommand>("commands",slot);
    guard();
    // Only a definitive refusal can retire a sale registration. A new
    // attempt still needs fresh status and a verified unspent replacement.
    if(!saved||action==="activate_sale"&&saved.status==="rejected"&&
        (BigInt(saved.signed.command.expected_revision)<BigInt(trade.revision)||
          saved.saleInputRefused&&saved.signed.command.expected_revision===trade.revision&&saved.signed.command.payload!==packed)){
      const command:TradeCommand={command_id:crypto.randomUUID(),actor:tradeActor(keys,trade.id),trade_id:trade.id,expected_revision:trade.revision,
        action,payload:packed,network:NETWORK,coordinator:COORDINATOR};
      // Observation, the grant and the command lookup can span the deadline.
      // Only a new signature needs fresh consent. Saved bytes remain replayable.
      if(action==="cancel_early"&&canCloseMakerTimeout(trade,command.actor,Date.now())!==(JSON.parse(packed).makerTimeout===true))
        throw new TradeValidationError("The funding deadline changed your options. Review the updated return before continuing.");
      const signed:SignedTradeCommand={command,signature:signTrade(tradeCommandBytes(command),keys,trade.id)};
      const reservation=reservationEntity(command);
      if(action==="pair_bond"&&trade.maker_role==="seller"&&!reservation)
        throw new TradeValidationError("The trade inputs are missing.");
      if(recoveryActions.has(action)||reservation){
        let member=await read<TradeMember>("members",trade.id);
        guard();
        if(!member||member.actor!==command.actor)throw new TradeValidationError("This trade's exact wallet terms must be saved before approval.");
        // A renewed draft signs a new escrow key. Bind the encrypted command
        // to that key without retiring the live membership before acceptance.
        if(action==="draft"){
          const {renewFrom,generation}=JSON.parse(packed);
          if(renewFrom){
            if(renewFrom!==member.generation||trade.maker!==member.actor||!generation||generation===renewFrom)
              throw new TradeValidationError("The offer changed. Review its current deposit before renewing.");
            member={...member,generation};
          }
        }
        const value=payload as {generation?:string;operation?:string;payout?:{signedArkTx:string};preparation?:{response:{arkTxid:string}};locks?:{txid:string}[];standing?:StandingWindowEnvelope};
        const operation=value.operation??value.preparation?.response.arkTxid??
          (value.payout?financialPSBT(value.payout.signedArkTx).id:value.locks?.[0]?.txid);
        // A bundled reservation commits the writer's encrypted submission
        // alongside the command. Do not nest that same ciphertext again.
        const [phases,standingState]=await Promise.all([
          archived?[archived.final]:operation&&action!=="publish"&&action!=="funding"
            ?localRecovery(keys.accountID,[`financial:${operation}:submit`,`financial:${operation}:finalize`]):[],
          value.standing?standingCheckpoint?.():undefined,
        ]);
        guard();
        if(value.standing&&!standingState?.window)throw new Error("The exact reputation recovery is missing.");
        const entity=reservation??`command:${command.command_id}`;
        const data={protocol:"arket.market.v1",kind:"trade-command",member,signed,
          ...(archived?{submitEvent:archived.submitEvent}:{}),
          phases:phases.map(({event,parts})=>({event,...(parts?{parts}:{})})),...(standingState?{standingState}:{})};
        // Each command has a unique ID. Validate the encrypted envelope before
        // committing an input reservation that could never reach admission.
        const bundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:NETWORK,entity,revision:1,parent:null,payload:data});
        const recovery=commandEnvelope(keys,member,command,bundle);
        const record={entity,...bundle,digest:recoveryDigest(data),pending:1 as const,background:1 as const};
        if(reservation){
          if(!journal||slot!==tradeCommandSlot(command))throw new TradeValidationError("The wallet cannot reserve the trade inputs.");
          const exact={...signed,recovery};
          await journal.reservations.save(record,exact,guard);
          onCreated?.();
          return {id:slot,signed:exact,status:"pending"};
        }
        await saveRecovery(keys.accountID,record,guard,null);
        guard();
        signed.recovery=recovery;
      }
      saved={id:slot,signed,status:"pending"};await writeCommand(saved,guard);guard();onCreated?.();
    }
    return saved;
  }
  // One durable owner for every signed market command: the exact command,
  // its recovery envelope and the persisted receipt. The full Receipt is
  // returned so non-trade grants (standing) ride the same transport; post is
  // the trade-shaped wrapper every financial caller keeps using.
  async function command(trade:Trade,action:Exclude<TradeCommand["action"],"prepared">,payload:unknown,retryRevision=true):Promise<Receipt>{
    await grant(trade.id);
    const packed=tradeCommandPayload(payload),slot=tradeCommandSlot({trade_id:trade.id,action,expected_revision:trade.revision,payload:packed});
    if(action==="standing"){
      const actor=tradeActor(keys,trade.id);
      // The peer's independent return can change the display revision after
      // issuance. Recover that original grant/command before creating a slot
      // at the new revision, including a failed local pass commit.
      // Renewed offers reuse the trade ID and actor. Only the exact claim
      // can supply this receipt, even if an earlier cycle has the same count.
      const receipts=await commandReceipts<Receipt>({trade:trade.id,actor,action,payload:packed,limit:1});guard();
      if(receipts.length)return receipts[0];
      const generation=details(trade).generation;
      for await(const pending of pendingCommands<SavedCommand>({trade:trade.id,actor,action})){
        guard();
        if(pending.signed.recovery&&pending.signed.recovery.generation!==generation)continue;
        if(pending.signed.command.payload!==packed)throw new Error("Financial saved reputation claim differs from its exact request.");
        try{return await sendReceipt(pending);}catch(error){
          if(!commandConflict(error,"revision_changed"))throw error;
        }
      }
    }
    let created=false;
    const saved=await saveCommand(trade,action,payload,packed,slot,{onCreated:()=>{created=true;}});
    if(!saved.inputsRefused&&saved.receipt)return acceptReceipt(saved,saved.receipt,"cached");
    try{return await sendReceipt(saved,created);}catch(error){
      if(!retryRevision||!commandConflict(error,"revision_changed"))throw error;
      if(action==="release"&&JSON.parse(packed).renewedRelease){
        const current=await call<Trade>("trade",{id:trade.id});
        if(!sameReleaseAfterRenewalApproval(trade,current,saved.signed.command.actor))throw error;
        // Reuse the exact proposal. A lost reply never enters this branch.
        return command(current,action,payload,false);
      }
      if(action!=="standing")throw error;
      // A peer can collect an independent return during this claim. The
      // refusal is already saved. Keep the original blinded request.
      const current=await call<Trade>("trade",{id:trade.id});
      const actor=saved.signed.command.actor,original=details(trade),latest=details(current);
      if(current.id!==trade.id||original.generation!==latest.generation||!closedTrade(trade,actor)||!closedTrade(current,actor)||
        !(trade.state===current.state||trade.state==="refunding"&&current.state==="refunded")||
        original.outcome!==latest.outcome||!sameRecoveryValue(original.earlyCancellation?.consent,latest.earlyCancellation?.consent))throw error;
      return command(current,action,payload,false);
    }
  }
  async function post(trade:Trade,action:Exclude<TradeCommand["action"],"prepared">,payload:unknown):Promise<Trade>{
    return (await command(trade,action,payload)).trade;
  }
  async function acceptRuling(trade:Trade,actor:string,bitcoinSelection?:true){
    const original=details(trade),executor=roleOf(trade,actor),ruling=original.ruling?.command.command_id;
    const eligible=(t:Trade,d:TradeDetails)=>t.state==="disputed"&&!d.executor&&!!executor&&roleOf(t,actor)===executor&&
      rulingSigner(t,executor,d)&&(!bitcoinSelection||d.bitcoinRecoveryRuling===ruling);
    if(!original.ruling||!eligible(trade,original))throw new Error("Review the current ruling before approving.");
    const payload={generation:original.generation,ruling,rulingDigest:rulingDigest(original.ruling),executor,bitcoinSelection};
    try{return (await command(trade,"accept_ruling",payload)).trade;}
    catch(error){
      if(!commandConflict(error,"revision_changed"))throw error;
      const current=await call<Trade>("trade",{id:trade.id}),latest=details(current);
      if(current.id!==trade.id||BigInt(current.revision)<=BigInt(trade.revision)||!sameSignedRuling(original,latest))
        throw new Error("Financial trade ruling changed. Review its exact outcome before approving again.");
      verifyRuling(current,undefined,latest);
      // A concurrent selection is an observation, never our receipt. Only
      // an unselected, still eligible ruling permits one new revision.
      if(latest.executor)return current;
      if(!eligible(current,latest))throw error;
      return post(current,"accept_ruling",payload);
    }
  }
  async function recordRefusal(saved:SavedCommand,change:CommandRefusal){
    await writeCommandRefusal(saved,change,guard);
    guard();return true;
  }
  // The journal can commit a pre-submission refusal just before interruption.
  async function retireRefusedContribution(saved:SavedCommand){
    const operation=JSON.parse(saved.signed.command.payload).operation;
    if(journal?.operations.get(operation)?.status!=="refused")return false;
    return recordRefusal(saved,{status:"rejected"});
  }
  // Dispatch and receipt recovery use the same policy. Unknown outcomes keep
  // both the signed command and its exact attempt, even with a familiar code.
  async function retainRefusal(saved:SavedCommand,failure:{status:number;code:string}){
    const {status,code}=failure;
    if(status!==409&&status!==400)return false;
    const command=saved.signed.command,{action,payload}=command;
    const changed=tradeChanged(failure);
    if(action==="activate_sale"){
      if(status!==409)return false;
      if(code==="sale_input_reserved"&&JSON.parse(payload).spentBy)
        return recordRefusal(saved,{status:"rejected",saleInputRefused:true});
      return code==="revision_changed"&&recordRefusal(saved,{status:"rejected"});
    }
    // A rejected fee schedule cannot become the approved replacement draft.
    // Keep uncertain deliveries pending, but never probe a definitive refusal.
    if(action==="draft"&&(code==="trade_terms"||JSON.parse(payload).renewFrom&&
      (changed||status===409&&code==="trade_exists"||status===400&&code==="recovery_invalid")))
      return recordRefusal(saved,{status:"rejected"});
    if(changed&&(offerAvailability(action)||action==="cancel_early"||action==="return_cancelled"))
      return recordRefusal(saved,{status:"rejected",transport:undefined});
    if(status!==409)return false;

    // A seller may already have an unresolved submission for this pairing.
    // Retire it before the reservation owner commits the exact input refusal.
    if(action==="pair_bond"&&code==="pairing_inputs"&&journal&&reservationEntity(command)){
      if(!verifyActorMessage(command.actor,saved.signed.signature,tradeCommandBytes(command)))
        throw new TradeValidationError("The original seller approval could not be verified.");
      await journal.retireSellerPairing(saved.signed,guard);
    }
    if(await journal?.reservations?.refuse(saved,failure,guard))return true;

    // A funded Take stays pending until its match or exact return is known.
    if(action==="match"&&savedTake(saved)){
      if(code!=="take_unobserved")return false;
      return recordRefusal(saved,{status:"pending",transport:undefined});
    }
    if(action==="complete"&&code==="pairing_unobserved")return recordRefusal(saved,{status:"pending",transport:undefined});
    // An authenticated negative observation is cached for the lifetime of
    // its service request. Keep the exact signed notification and existing
    // deposit, but ask for a fresh observation on the next check.
    if(action==="publish"&&code==="publish_unobserved")
      return recordRefusal(saved,{status:"pending",transport:undefined});
    if(action==="chat"&&["chat_full","chat_closed","trade_state"].includes(code)){
      await recordRefusal(saved,{status:"rejected"});
      throw new SavedChatRefusal(code==="chat_full"
        ?"This conversation has reached its size limit. Your unsent message is available to edit."
        :"The trade service declined this message. Your unsent message is available to edit.");
    }
    if(action==="funding"&&(code==="standing_admission"||code==="draft_expired")||
      action==="standing"&&code==="standing_changed"||
      code==="revision_changed"&&["funding","publish","match","complete","prepared","standing","accept_ruling","evidence"].includes(action))
      return recordRefusal(saved,{status:"rejected"});

    const batch=action==="renew_escrow"||action==="withdraw"&&JSON.parse(payload).refresh;
    if((batch||action==="accept_ruling")&&(code==="trade_state"||code==="refresh_pending"))return recordRefusal(saved,{status:"pending",transport:undefined});
    if(action==="renew_escrow"&&code==="renewal_expired"&&!JSON.parse(payload).refresh?.feeSats||
      action==="pair_bond"&&(code==="revision_changed"||code==="funding_expired")||
      action==="payout"&&(code==="revision_changed"||code==="trade_state")||
      changed&&approvalReceiptActions.has(action))
      return recordRefusal(saved,{status:"rejected",transport:undefined});
    return false;
  }
  async function verifyPayoutReceipt(saved:SavedCommand,receipt:Receipt){
    const c=saved.signed.command,trade=receipt.trade;
    const {generation,operation,preparation}=JSON.parse(c.payload),d=details(trade);
    if(receipt.command_id!==c.command_id||trade.id!==c.trade_id||d.generation!==generation||
      BigInt(trade.revision)!==BigInt(c.expected_revision)+1n)
      throw new Error("Financial receipt does not identify the exact saved command.");
    // The taker can observe another wallet's pairing or retire a conflicted
    // seller pairing. A retry of our own payout also has a transport, but
    // still requires the exact transaction and local observation.
    const pairing=trade.state==="matched"&&!d.outcome&&!d.released;
    const takerCheck=pairing&&c.actor===trade.taker&&!!saved.transport;
    const retired=takerCheck&&trade.maker_role==="seller"&&!d.makerBondPaired&&!d.pairingConsent;
    const leg=d.outcome==="early_refund"?d.earlyCancellation?.returns[c.actor]:undefined;
    const exact=c.action==="prepared"
      ? preparation?.response?.arkTxid===operation&&sameRecoveryValue(leg?leg.preparation:d.preparation,preparation)
      : leg?leg.observed===operation
      : d.released?financialPSBT(d.released.signedArkTx).id===operation&&["completed","refunded","withdrawn","resolved"].includes(trade.state)
      : retired||pairing&&d.makerBondPaired&&d.locks.some(l=>l.role==="maker_bond"&&l.txid===operation&&l.vout===0);
    if(!/^[0-9a-f]{64}$/.test(operation)||d.outcome==="early_refund"&&!leg||!exact)
      throw new Error("Financial receipt differs from the exact authorized payout.");
    verifyTerms(trade,d);
    if(c.action==="complete"&&!takerCheck&&(!journal||journal.operations.get(operation)?.status!=="observed"&&
       !await journal.observe(operation,observeArkFinalization,guard)))
      throw new FinancialPending("Waiting to verify the saved payout outputs.");
  }
  // A later trade revision no longer contains the co-signed transaction.
  // Keep the command pending until its exact recovery material is durable.
  async function verifyPairingReceipt(saved:SavedCommand,receipt:Receipt){
    const command=saved.signed.command,trade=receipt.trade,d=details(trade),payload=JSON.parse(command.payload);
    const consent=trade.maker_role==="seller"?payload.pairingConsent:saved.signed;
    if(!onPairing||receipt.command_id!==command.command_id||trade.id!==command.trade_id||
      trade.maker!==command.actor||trade.state!=="matched"||BigInt(trade.revision)!==BigInt(command.expected_revision)+1n||
      d.outcome!=="pairing"||d.generation!==payload.generation||!d.pairingConsent||!consent||
      d.pairingConsent.signature!==consent.signature||!sameSignedFields(d.pairingConsent.command,consent.command))
      throw new TradeValidationError("The deposit pairing receipt differs from the approved trade.");
    await onPairing(trade,verifyTerms(trade,d));
    guard();
  }
  // Dispatch, replay and writer handoffs must agree on what a receipt
  // proves. Only a direct reply advances foreground progress. Reusing a
  // retained receipt never rewrites the command or announces it again.
  async function acceptReceipt(saved:SavedCommand,receipt:Receipt,source:"dispatch"|"recovery"|"cached"){
    const command=saved.signed.command;
    let progress=source==="dispatch"?onReceipt:undefined;
    switch(command.action){
      case "activate_sale":{
        const d=verifyTerms(receipt.trade),payload=JSON.parse(command.payload);
        if(receipt.command_id!==command.command_id||receipt.trade.id!==command.trade_id||
          receipt.trade.revision!==command.expected_revision||receipt.trade.maker!==command.actor||
          !["listed","paused"].includes(receipt.trade.state)||d.generation!==payload.generation||!sameEscrowLocks(d.locks,payload.locks))
          throw new TradeValidationError("The sale approval does not match this listing.");
        progress=undefined;
        break;
      }
      case "match":
        // A live event or archive can win this same command slot.
        if(source==="cached")return verifyMatchReceipt(saved,receipt).receipt;
        await retainMatchReceipt(saved,receipt,guard);
        progress?.(receipt.trade);
        return receipt;
      case "prepared":case "complete":
        await verifyPayoutReceipt(saved,receipt);
        break;
      case "funding":case "publish":
        await verifyDepositReceipt(saved.signed,receipt,journal,verifyTerms,guard);
        break;
      case "pair_bond":
        await verifyPairingReceipt(saved,receipt);
        break;
      case "replace_payout":{
        const {trade}=receipt,d=verifyTerms(trade),approved=JSON.parse(command.payload);
        if(receipt.command_id!==command.command_id||trade.id!==command.trade_id||roleOf(trade,command.actor)!=="buyer"||
          !["funded","payment_sent"].includes(trade.state)||BigInt(trade.revision)!==BigInt(command.expected_revision)+1n||
          d.generation!==approved.generation||!sameEscrowLocks(approved.locks,d.locks)||!d.payout||!sameRecoveryValue(approved.payout,d.payout))
          throw new TradeValidationError("The payout receipt differs from the approved escrow.");
        break;
      }
      default:
        if(command.action==="draft"&&receipt.trade?.details){
          if(receipt.command_id!==command.command_id||receipt.trade.id!==command.trade_id||
            details(receipt.trade).generation!==JSON.parse(command.payload).generation)
            throw new TradeValidationError("The draft receipt differs from the approved offer.");
          if(source!=="cached")fees.observe(receipt.trade);
        }
        // Ordinary approvals can update the room while the local write runs.
        if(command.action!=="chat"&&receipt?.trade)progress?.(receipt.trade);
        progress=undefined;
    }
    if(source!=="cached")await writeCommand({...saved,status:"done",receipt},guard);
    guard();
    progress?.(receipt.trade);
    return receipt;
  }
  function saveReceipt(saved:SavedCommand,receipt:Receipt){
    return acceptReceipt(saved,receipt,"recovery");
  }
  async function lookupReceipt(saved:SavedCommand){
    const c=saved.signed.command;
    if(!saved.transport&&!(saved.status==="pending"&&retryableOfferRequest(c.action))&&!savedTake(saved)&&!payoutPhase(saved)&&
      !(saved.signed.recovery&&(c.action==="pair_bond"||
        c.action==="standing"||c.action==="payout"||
        (c.action==="withdraw"||c.action==="renew_escrow"||c.action==="cancel_early"||c.action==="return_cancelled")&&JSON.parse(c.payload).refresh)))return undefined;
    const response=await request("receipt",saved.signed);
    if(response.status===404)return undefined;
    return saveReceipt(saved,await resultOf<Receipt>(response,saved));
  }
  // A passive check may continue after a recorded refusal. A sender must
  // surface that refusal instead of treating it as a missing receipt.
  async function recoverReceipt(saved:SavedCommand,trade:Trade){
    const c=saved.signed.command,phase=payoutPhase(saved);
    if(phase){
      if(c.trade_id!==trade.id||JSON.parse(c.payload).generation!==details(trade).generation)return;
      await grant(trade.id);
    }
    try{
      const receipt=await lookupReceipt(saved);
      // Retire a missing payout command only once the authenticated row
      // has passed its signed revision. An unsent finalization can still
      // resume, and does not yet have any outputs to observe.
      if(!receipt&&phase&&BigInt(trade.revision)>BigInt(c.expected_revision))
        await recordRefusal(saved,{status:"rejected"});
      return receipt;
    }
    catch(error){if(!(error instanceof SavedCommandRefusal))throw error;}
  }
  async function reconcilePending(saved:SavedCommand,trade:Trade,mode:"passive"|"sync"){
    if(payoutPhase(saved))return (await recoverReceipt(saved,trade))?.trade;
    const {action}=saved.signed.command;
    if((action==="funding"||action==="publish")&&await retireRefusedContribution(saved))return;
    if((action==="funding"||action==="publish")&&JSON.parse(saved.signed.command.payload).generation){
      // Bundled approvals belong to the journal. Receipt recovery can read
      // them, but cannot disclose the reservation or publish ahead of it.
      if(mode==="passive"||trade.revision===saved.signed.command.expected_revision)return;
      await grant(trade.id);
      return (await recoverReceipt(saved,trade))?.trade;
    }
    const dispatched=saved.transport?.request.operation==="command";
    const pairing=action==="pair_bond"&&trade.maker===saved.signed.command.actor&&details(trade).makerBondPaired;
    if(mode==="passive"||pairing){
      if(!["match","funding","pair_bond","payout","replace_payout","cancel","refund","release"].includes(action))return;
      if(!dispatched&&!pairing&&!(action==="match"&&matchingTakeTerms(trade,saved)))return;
      await grant(trade.id);
      return (await recoverReceipt(saved,trade))?.trade;
    }
    if((action==="pair_bond"||action==="payout")&&trade.state!=="matched"){
      if(dispatched){await grant(trade.id);await recoverReceipt(saved,trade);}
      return;
    }
    if(approvalReceiptActions.has(action)){
      if(dispatched)return (await recoverReceipt(saved,trade))?.trade;
      return;
    }
    // Only active sync may replay these exact commands. A newer trade can
    // still reconcile an interrupted contribution after a refusal.
    if(!["draft","funding","publish","pair_bond","cancel_early","return_cancelled"].includes(action))return;
    await grant(trade.id);
    try{return (await sendReceipt(saved)).trade;}
    catch(error){
      if(!(error instanceof ServiceError&&tradeChanged(error))&&
        !(action==="funding"&&(commandConflict(error,"standing_admission")||commandConflict(error,"draft_expired")))&&
        !(action==="pair_bond"&&commandConflict(error,"funding_expired")))throw error;
    }
  }
  async function dispatchSaved(saved:SavedCommand){
    guard();const channel=await access();guard();
    const response=await measured(keys.accountID,"service","command dispatch "+saved.signed.command.action,()=>
      channel.sendSaved("command",saved.signed,saved.transport,async transport=>{
        saved={...saved,status:"pending",transport};
        await measured(keys.accountID,"service","command local commit",()=>writeCommand(saved,guard));
      },guard));
    guard();
    return {saved,response};
  }
  async function sendReceipt(saved:SavedCommand,firstDispatch=false){
    if(saved.inputsRefused)throw new TradeValidationError("These trade inputs were refused. Review the current trade before approving again.");
    if(!firstDispatch){
      const existing=await lookupReceipt(saved);
      if(existing)return existing;
    }
    if(payoutPhase(saved)==="prepared")throw new FinancialPending("Payout preparation requires its exact finalization.");
    const first=!saved.transport;
    const sent=await dispatchSaved(saved);
    saved=sent.saved;
    const receipt=await resultOf<Receipt>(sent.response,saved);
    await acceptReceipt(saved,receipt,"dispatch");
    if(first&&receipt?.trade&&onReceipt){
      const {action,actor,command_id}=saved.signed.command;
      // A late approval can succeed as a no-op after another branch won.
      if(action==="release"||action==="refund"||action==="accept_ruling"&&
        details(receipt.trade).rulingConsents?.[actor]?.command.command_id===command_id)onReceipt(receipt.trade,action);
    }
    return receipt;
  }
  function saveChat(trade:Trade,payload:unknown,approval?:string){
    // A local save needs no connection. resumeChat grants access before
    // every delivery attempt, including the first one after an unlock.
    return saveCommand(trade,"chat",payload,tradeCommandPayload(payload),`${trade.id}:chat:${approval??crypto.randomUUID()}`);
  }
  async function send(saved:SavedCommand){return (await sendReceipt(saved)).trade;}
  // A command accepted before going offline can later receive a definitive
  // refusal. A newer trade alone never releases its inputs or resends it.
  async function reconcileReservation(saved:SavedCommand,trade:Trade){
    if(!journal)throw new TradeValidationError("The wallet cannot reconcile the trade inputs.");
    const {command:c,recovery}=saved.signed,d=details(trade);
    if(saved.inputsRefused||!recovery||c.trade_id!==trade.id||recovery.generation!==d.generation||
      BigInt(c.expected_revision)>=BigInt(trade.revision))return;
    if(c.action==="pair_bond"){
      if(trade.maker_role!=="seller"||trade.maker!==c.actor||d.makerBondPaired||d.pairingConsent||d.outcome==="pairing")return;
    }else if(c.action!=="renew_escrow"||d.renewal?.command.command_id===c.command_id||
      d.readinessRenewal?.command.command_id===c.command_id||d.renewalHistory?.some(step=>step.consent.command.command_id===c.command_id))return;
    await grant(trade.id);
    await recoverReceipt(saved,trade);
  }
  async function resumeBatchApproval(trade:Trade,action:"payout"|"renew_escrow"|"withdraw"|"cancel_early"|"return_cancelled",payout?:Payout){
    const scope={trade:trade.id,actor:tradeActor(keys,trade.id),action};
    const revision=BigInt(trade.revision);
    const receipts=await commandReceipts<Receipt>(scope);
    guard();
    const newer=receipts.find(receipt=>BigInt(receipt.trade.revision)>revision);
    if(newer)return newer.trade;
    for await(const saved of pendingCommands<SavedCommand>(scope)){
      guard();
      const command=saved.signed.command,payload=JSON.parse(command.payload);
      if(!payload.refresh&&action!=="payout")continue;
      await grant(trade.id);
      if(command.expected_revision===trade.revision){
        const d=details(trade);
        if(payload.generation!==d.generation||!sameEscrowLocks(payload.locks,d.locks)||
          action==="payout"&&(!payload.refresh||!payout||payload.payout?.signedArkTx!==payout.signedArkTx||
            payload.payout.pendingProof!==payout.pendingProof||JSON.stringify(payload.payout.checkpointTxs)!==JSON.stringify(payout.checkpointTxs))||
          action==="renew_escrow"&&payload.dispute!==d.dispute?.command.command_id)
          throw new TradeValidationError("The saved escrow batch approval differs from the current trade.");
        return send(saved);
      }
      const receipt=await recoverReceipt(saved,trade);
      if(receipt&&BigInt(receipt.trade.revision)>revision)return receipt.trade;
    }
    guard();
  }
  async function completeArk(trade:Trade,operation:string,observed?:(id:string)=>Trade|undefined){
    await grant(trade.id);
    const payload={generation:details(trade).generation,operation},packed=tradeCommandPayload(payload);
    let pending:SavedCommand|undefined;
    for await(const value of pendingCommands<SavedCommand>({trade:trade.id,actor:tradeActor(keys,trade.id),action:"complete"}))
      if(value.signed.command.payload===packed){pending=value;break;}
    guard();
    async function submit(snapshot:Trade,saved?:SavedCommand){
      try{return saved?await send(saved):await post(snapshot,"complete",payload);}
      catch(error){
        if(commandConflict(error,"pairing_unobserved")&&snapshot.state==="matched"&&details(snapshot).outcome==="pairing")
          throw new PairingObservationPending(snapshot);
        throw error;
      }
    }
    try{return await submit(trade,pending);}
    catch(error){
      if(!commandConflict(error,"revision_changed"))throw error;
      // Only a definitive rejection permits a command at a newer revision.
      // Lost responses retain the original signed command for receipt recovery.
      const original=details(trade);
      const paired=(latest:TradeDetails)=>original.outcome==="pairing"&&latest.generation===original.generation&&latest.makerBondPaired&&
        original.pairingConsent&&latest.pairingConsent&&recoveryDigest(latest.pairingConsent)===recoveryDigest(original.pairingConsent)&&
        latest.locks.some(lock=>lock.role==="maker_bond"&&lock.txid===operation&&lock.vout===0);
      // The coordinator can record the pairing before the taker's check. Only observe an
      // exact completed pairing here. A retry still needs a direct read.
      const newer=observed?.(trade.id);
      if(newer?.id===trade.id&&BigInt(newer.revision)>BigInt(trade.revision)&&newer.details&&paired(details(newer)))return newer;
      const current=await call<Trade>("trade",{id:trade.id}),latest=details(current);
      if(current.id!==trade.id||latest.generation!==original.generation)
        throw new Error("Financial completion belongs to a different trade or generation. Retain the exact operation.");
      if(paired(latest))return current;
      if(original.outcome==="early_refund"&&latest.outcome==="early_refund"){
        const actor=tradeActor(keys,trade.id),leg=latest.earlyCancellation?.returns[actor],before=original.earlyCancellation?.returns[actor];
        if(leg&&!leg.batch&&before&&recoveryDigest(leg.consent)===recoveryDigest(before.consent)&&financialPSBT(leg.payout.signedArkTx).id===operation){if(leg.observed===operation)return current;return submit(current);}
      }
      if(latest.outcome!==original.outcome||
        !latest.released||!original.released||
        financialPSBT(latest.released.signedArkTx).id!==operation||financialPSBT(original.released.signedArkTx).id!==operation||
        recoveryDigest(latest.released)!==recoveryDigest(original.released))
        throw new Error("Financial completion outcome changed. Retain the exact operation.");
      return submit(current);
    }
  }

  async function availability(trade:Trade,action:"pause"|"resume"|"discard",retryRevision?:string){
    return exclusive(`arket.offer:${keys.accountID}:${trade.id}`,()=>changeAvailability(trade,action,retryRevision));
  }
  async function changeAvailability(trade:Trade,action:"pause"|"resume"|"discard",retryRevision?:string){
    guard();
    const actor=tradeActor(keys,trade.id),member=await read<TradeMember>("members",trade.id);guard();
    if(!member||member.actor!==actor||actor!==trade.maker)
      throw new Error("Financial offer availability needs its original maker and saved generation.");
    const d=details(trade);
    if(member.generation!==d.generation){
      verifyTradeConsent(trade,d);
      await memberForTerms(keys,member,trade,d);guard();
    }
    const pending=await pendingOfferChange(trade.id,actor);
    guard();
    if(pending&&pending.hint.action!==action)return {pendingAvailability:[pending.hint]} satisfies WalletReply;
    // Never turn a review of a saved retry into a new command.
    if(retryRevision!==undefined&&pending?.hint.revision!==retryRevision)
      return {availabilityFailure:"The saved action changed. Check the offer again."};
    try {
      if(pending){await grant(trade.id);guard();return {trade:await send(pending.saved)};}
      return {trade:await post(trade,action,{generation:d.generation})};
    }catch(error){
      guard();
      if(error instanceof SavedCommandRefusal){
        // The command owner retained the refusal. Read its current outcome;
        // never rebase or issue the opposite command automatically.
        guard();const current=await call<Trade>("trade",{id:trade.id});guard();
        return {trade:current,availabilityFailure:current.taker?"This offer was taken. Open the trade to continue.":
          action==="discard"?"This draft has reserved funding and cannot be deleted.":action==="resume"?"This offer could not be resumed. Check its current state and deposit before retrying.":"This offer changed before it could be paused. Check its current state."};
      }
      throw error;
    }
  }

 return {call,fees,verifyTerms,saveReceipt,lookupReceipt,reconcilePending,retainRefusal,retireRefusedContribution,sendReceipt,saveChat,saveCommand,grant,post,acceptRuling,command,completeArk,availability,resumeBatchApproval,reconcileReservation};
}
export function readTradeChat(keys:WalletKeys,trade:Trade,actor:string,messages:SignedTradeCommand[],withProof:boolean){
  const peer=actor===trade.maker?trade.taker:trade.maker;
  let conversation:Uint8Array|undefined;
  try{
    const decoded=messages.map(message=>{
      const c=message.command;
      if(c.action!=="chat"||![actor,peer].includes(c.actor)||!verifiedTraderCommandBytes(trade.id,message))
        throw new Error("Financial trade chat signature is invalid.");
      conversation??=tradeConversationKey(keys,trade);
      const payload=JSON.parse(c.payload),decrypted=decryptTradeMessage(payload.cipher,conversation) as {text:string;salt:string};
      if(typeof decrypted.text!=="string"||decrypted.text.length>2000||
        chatCommitment(trade,c.actor,decrypted.text,decrypted.salt)!==payload.commitment)
        throw new Error("The signed conversation could not be authenticated. Keep its saved records.");
      return {id:c.command_id,actor:c.actor,text:decrypted.text,salt:decrypted.salt,pending:false,proof:withProof?message:undefined};
    });
    if(withProof||["disputed","adjudicating"].includes(trade.state)){
      const boundary=details(trade).disputeTranscript??[];
      if(decoded.length!==boundary.length||decoded.some((message,index)=>message.id!==boundary[index])||
        chatTranscriptDigest(messages)!==details(trade).disputeTranscriptDigest)
        throw new Error("Financial dispute chat differs from its frozen transcript.");
    }
    return decoded;
  }finally{conversation?.fill(0);}
}

export function requireTradeIdle(operations:Iterable<FinancialOperation>,keys:WalletKeys,cancellation?:TradeInput){
  const cancellationTrade=cancellation?settlementPlan(cancellation):undefined;
  const returning=cancellationTrade?.outcome==="early_refund"
    ?settlementPlan(cancellationTrade.trade,{outcome:"early_refund",actor:tradeActor(keys,cancellationTrade.trade.id),parsed:cancellationTrade.details}).locks
    :undefined;
  let history:ReturnType<typeof escrowLockHistory>|undefined;
  if([...operations].some(op=>{
    if(op.status!=="uncertain")return false;
    const submit=op.stages.get("submit"),approval=submit?.stage==="submit"?submit.payment:undefined;
    const ownTrade=submit?.stage==="submit"?(submit.funding?.member.id??approval?.member.id):undefined;
    if(ownTrade&&ownTrade!==cancellationTrade?.trade.id)return false;
    if(returning&&submit?.stage==="submit")try{
      const inputs=parseSubmit(submit.request).inputs;
      // Independent returns may overlap in time, never in inputs. Keep
      // the old record/exclusions; unknown or shared bindings stay blocked.
      if(inputs.length&&inputs.every(input=>!returning.some(lock=>lock.txid===input.txid&&lock.vout===input.vout)))return false;
    }catch{/* Missing exact input bindings remain conservatively fenced. */}
    // Only this buyer's unexecuted recipient approvals may coexist with
    // cancellation or dispute, including approvals for proven earlier inputs.
    if(!cancellationTrade||!approval||op.stages.has("finalize")||approval.purpose!=="recipient-approval")return true;
    const {trade,details:d}=cancellationTrade,{member,snapshot}=approval,prior=details(snapshot);
    if(snapshot.id!==trade.id||member.id!==trade.id||member.actor!==tradeActor(keys,trade.id)||
      roleOf(trade,member.actor)!=="buyer"||roleOf(snapshot,member.actor)!=="buyer"||
      member.generation!==d.generation||prior.generation!==d.generation||prior.outcome!==undefined||
      member.coordinator.authority!==d.arbiter||prior.arbiter!==d.arbiter||member.address!==participant(trade,"buyer",d).address)return true;
    history??=escrowLockHistory(trade,d);
    return !history.some(locks=>sameEscrowLocks(prior.locks,locks));
  }))
    throw new Error("Financial trade must finish the exact saved wallet operation before starting another effect.");
}

function payoutIntent({outcome}:TradeDetails):TradeProgressIntent{
  switch(outcome){
    case "pairing":return "secure";
    case "withdrawal":return "withdraw";
    case "early_refund":return "return";
    case "refund":return "refund";
    case "dispute":return "ruling";
    default:return "release";
  }
}

type InstructionChoice=TradeActionRequest["paymentInstructions"];
type Session={instructions?:ReturnType<typeof paymentInstructions>;chatResult:(result:import("./types").ChatResult)=>void;keys:WalletKeys;device:Uint8Array;connection:Awaited<ReturnType<typeof connectArk>>;journal:FinancialJournal;
  outbox:RecoveryOutbox;sessionActor:string;standing:StandingOwner;access:()=>Promise<ServiceAccess>;
  archiveStanding?:(cursor:string)=>ReturnType<WriterSession["archive"]>;
  capture:(trade:Trade,member:TradeMember)=>void;
  enqueueTradeWork:(work:()=>Promise<void>)=>Promise<boolean>;
  pendingTrade?:(id:string)=>Trade|undefined;
  currentProgress?:(id:string)=>TradeProgress|undefined;
  beforeFunding:()=>void;reservationsKnown:()=>boolean;
  progress:(progress:TradeProgress)=>void;
  refresh:()=>Promise<void>};

// Scheduling hint only. A later renewal or return can replace the original
// lock in the room. The actor and generation still have to match our journal.
export function pendingMakerPairing(journal:FinancialJournal|undefined,trade:Trade,actor:string,parsed?:TradeDetails){
  if(actor!==trade.maker||!trade.details||!journal?.operations.size)return;
  const d=parsed??details(trade);
  if(!d.makerBondPaired||!d.pairingConsent||d.offlinePairing?.operation)return;
  let id=d.locks.find(lock=>lock.role==="maker_bond")?.txid;
  if(!id||d.readinessProof||d.refreshProof)id=pairingEvidence(trade,d)?.operation;
  const op=id&&journal.operations.get(id);
  if(!op||op.status!=="uncertain"||op.stages.has("finalize"))return;
  const submit=op.stages.get("submit"),member=submit?.stage==="submit"?submit.payment?.member:undefined;
  if(member?.actor===actor&&member.id===trade.id&&member.generation===d.generation)
    return {id:op.id,consent:d.pairingConsent};
}

// This is orchestration of the one wallet journal, outbox and writer transport.
// It has no separate spending queue, balance ledger, signer or retry engine.
export function tradeSession(s:Session){
  const {keys,connection,journal}=s,wallet=connection.wallet;
  const admitted=new Map<string,WalletReply["escrowCheck"]>();
  const checkingChat=new Map<string,{trade:Trade;work:Promise<WalletReply["escrowCheck"]>}>();
  let closed=false;
  const guard=()=>{if(closed)throw new Error("Financial trade wallet session changed.");};
  let renewalReview:string|undefined;
  function emitProgress(intent:TradeProgressIntent,source:string|Trade,
    update?:Partial<Pick<TradeProgress,"stage"|"pending"|"funding"|"revision"|"takeRecovery"|"milestone"|"depositID"|"error">>){
    const subject=typeof source==="string"?{id:source}:{id:source.id,trade:source};
    s.progress({...subject,intent,stage:tradeProgressText[intent],pending:true,...update});
  }
  // One transient handoff from a newly verified approval, not a display cache.
  // A different approval or a resumed operation falls back to the exact read.
  let approvedPayout:Trade|undefined;
  const {call,fees,verifyTerms,saveReceipt,lookupReceipt,reconcilePending,retireRefusedContribution,sendReceipt,
    saveChat,saveCommand,grant,post,acceptRuling,command,completeArk,resumeBatchApproval,reconcileReservation
  }=tradeCommands(keys,s.sessionActor,{
    guard,access:s.access,journal,wallet,standingCheckpoint:s.standing.checkpoint,onReceipt,onPairing:recordPairing,
  });
  function onReceipt(trade:Trade,action?:TradeCommand["action"]){
    if(action){approvedPayout=trade;return;}
    // The worker clears progress on completion or failure. A later receipt
    // (including a chat acknowledgement) must never revive an old operation.
    const current=s.currentProgress?.(trade.id);
    if(!current?.pending)return;
    try{verifyTerms(trade);}catch{return;}
    s.progress({id:trade.id,stage:current.stage,pending:true,intent:current.intent,funding:current.funding,milestone:current.milestone,depositID:current.depositID,trade});
  }
  const writers=new Map<string,WriterSession>();
  function writerFor(trade:Trade){
    guard();
    const generation=details(trade).generation,scope=`${trade.id}:${generation}`;
    let writer=writers.get(scope);
    if(!writer){
      writer=new WriterSession(keys,{
        device:s.device,access:s.access,journal:()=>closed?undefined:journal,
        scope:{trade_id:trade.id,generation,actor:tradeActor(keys,trade.id),authority:walletNetwork.arbiter},
      });
      writers.set(scope,writer);
    }
    return writer;
  }
  function checkReservations(){
    guard();
    // Reservation admission precedes any writer claim, including resumption.
    if(!s.reservationsKnown())throw new Error("Financial restore this account's saved reservations before approving locked funds.");
  }
  function authority(trade:Trade,operation?:string,mode?:TradeWriterMode){
    checkReservations();
    return writerFor(trade).acquire(operation,mode);
  }
  const members=new Map<string,TradeMember>();
  // Both participants' signed terms, the winning match and the actual locks
  // must still describe the same payment when the observation arrives.
  function payoutScope(trade:Trade,d:TradeDetails){
    return recoveryDigest({trade:trade.id,generation:d.generation,locks:d.locks,
      maker:d.makerConsent.signature,taker:d.takerConsent?.signature,pairing:d.pairingConsent?.signature,
      match:d.matchProof?.signature,principal:trade.principal_sats,makerFee:trade.maker_fee_sats,takerFee:trade.taker_fee_sats,
      fee:d.feeAddress,operator:d.operator,arbiter:d.arbiter,delay:d.delay});
  }
  function previewPayout(trade:Trade,d:TradeDetails,member:TradeMember,operation:string){
    // The two contributions use the same script. The maker's replacement
    // is output zero, including any seller principal. No wallet inputs or
    // change need to be disclosed to the taker.
    const taker=d.locks[1];
    const paired={...d,makerBondPaired:true as const,outcome:undefined,released:undefined,locks:[
      {role:"maker_bond" as const,txid:operation,vout:0,value:lockValue(trade,{makerBondPaired:true},"maker_bond"),script:taker.script},taker,
    ]};
    const plan=settlementPlan(trade,{parsed:paired});
    return {id:trade.id,receipt:d.pairingConsent?.signature,scope:payoutScope(trade,paired),
      payout:signPayout(wallet,keys,member,plan).catch(()=>undefined)};
  }
  // One in-memory preview per session. A cold wallet, concurrent trade or
  // failed preview uses the normal approval path after verifying funding.
  let buyerPreview:ReturnType<typeof previewPayout>|undefined;
  function observeRead(trade:Trade){
    guard();
    const d=fees.observe(trade);
    if(trade.state!=="matched"||d.outcome!=="pairing"||!d.pairingConsent||
      d.makerBondPaired||d.locks.length!==2||buyerPreview?.receipt===d.pairingConsent.signature)return;
    if(trade.maker_role==="buyer"&&(!d.offlinePairing?.operation||disputeWindowOpen(d,Date.now())))return;
    const member=members.get(trade.id);
    const buyer=trade.maker_role==="buyer"?d.maker:d.taker;
    if(!member||member.actor!==buyer?.actor||member.generation!==d.generation||member.address!==buyer.address)return;
    verifyTerms(trade,d);
    buyerPreview=previewPayout(trade,d,member,pairingEvidence(trade,d)!.operation);
  }
  // One selected, unadmitted review. SDK allocation stays with its wallet;
  // no participant, command, standing use or reservation is created here.
  let reviewing:{scope:string;work:Promise<TradeMember>;profile?:ReturnType<typeof person>;discardChallenge?:()=>void}|undefined;
  function reviewMember(trade?:Trade){
    guard();const scope=trade?`${trade.id}:${details(trade).generation}`:"draft";
    if(reviewing?.scope===scope)return reviewing.work;
    reviewing?.discardChallenge?.();
    const id=trade?.id??crypto.randomUUID(),generation=trade?details(trade).generation:crypto.randomUUID();
    const previous=reviewing?.work;
    const work=Promise.resolve().then(async()=>{
      if(previous)await previous.catch(()=>{});guard();
      if(reviewing?.work!==work)throw new Error("Financial review selection changed.");
      const member=trade?await read<TradeMember>("members",id):undefined;guard();
      if(reviewing?.work!==work)throw new Error("Financial review selection changed.");
      if(member){
        if(member.generation===generation)return member;
        // A refused or returned take can be followed by a fresh offer. Reuse
        // only this wallet's receiving contract. Acceptance checks pending
        // attempts first and signs the reviewed generation from scratch.
        if(!trade||trade.state!=="listed"||trade.taker||member.actor===trade.maker||
          member.protocol!=="arket.market.v1"||member.actor!==tradeActor(keys,id)||
          member.coordinator?.network!==NETWORK||member.coordinator.authority!==walletNetwork.arbiter||
          !JSON.parse(verifyTerms(trade).makerConsent.command.payload).renewFrom)
          throw new Error("Financial trade generation changed.");
        return {...member,generation};
      }
      const allocated=await measured(keys.accountID,id,"trade member allocation",()=>newTradeMember(wallet,keys,id,generation,walletNetwork.arbiter));guard();return allocated;
    }).catch(error=>{if(reviewing?.work===work)reviewing=undefined;throw error;});
    reviewing={scope,work};return work;
  }

  async function review(trade?:Trade,channel?:Pick<ServiceAccess,"prepareGrant">){
    guard();
    // Warm the default public tree and its approval code. The final choice,
    // inputs and signatures still belong to the approved funding request.
    if(trade?.state==="draft"){
      if(trade.maker!==tradeActor(keys,trade.id))return;
      const d=details(trade),limitSats=automaticPairingLimit(trade,d);
      if(limitSats)void import("./offline-pairing-approval").catch(()=>{});
      escrowScript(binding(trade,"maker_bond",limitSats?{...d,offlinePairing:d.offlinePairing??{limitSats,...((trade.maker_role==="buyer"||d.directFunding.readyOnJoint)&&{joint:true})}}:d));
      return;
    }
    const candidate=reviewMember(trade),active=reviewing,member=await candidate;guard();
    if(!active||active!==reviewing||trade&&(trade.state!=="listed"||trade.taker))return;
    // An open market session can fetch the empty challenge during data entry.
    // No grant, trade persona or offer terms leave the wallet here.
    active.discardChallenge??=channel?.prepareGrant(member.actor);
    // Reuse only the selected wallet's public identity. Appearance, amount,
    // observed locks and the actual transaction are resolved at approval.
    const profile=await (active.profile??=person(member).catch(error=>{active.profile=undefined;throw error;}));
    guard();
    if(trade&&active===reviewing)escrowScript(binding(trade,"taker_bond",{...details(trade),taker:profile}));
  }

  function requireIdle(cancellation?:TradeInput){
    requireTradeIdle(journal.operations.values(),keys,cancellation);
  }
  const checkedReservations=new Map<string,string>();
  const memberFor=async(trade:Trade)=>{
    guard();
    const d=verifyTerms(trade);
    const cached=members.get(trade.id);let member=cached??await read<TradeMember>("members",trade.id)??tradeMembers(journal).get(trade.id);
    guard();
    const changed=member&&member.generation!==d.generation;
    if(member&&changed){member=await memberForTerms(keys,member,trade,d);guard();}
    if(!member||member.protocol!=="arket.market.v1"||member.coordinator?.authority!==walletNetwork.arbiter||
      member.coordinator.network!==NETWORK||member.actor!==tradeActor(keys,trade.id)||member.generation!==d.generation)
      throw new Error(tradeMembershipRequired);
    await fees.confirm(trade,d,()=>call<Trade>("trade",{id:trade.id}));guard();
    if(!cached){await installTradeMember(wallet,keys,member);guard();}
    // The signed renewal already backs up its generation. Keep the original
    // receiving contract's backup intact, even while its upload is pending.
    if(changed){await writeMember(member);guard();}
    if(journal?.reservations?.inputs.length&&checkedReservations.get(trade.id)!==trade.revision){
      if(d.paymentReadyAt)await restoreReservedCommands("renew_escrow",member,trade);
      if(member.actor===trade.maker&&trade.maker_role==="seller"&&!d.makerBondPaired&&!d.pairingConsent&&d.outcome!=="pairing")
        await restoreReservedCommands("pair_bond",member,trade);
      guard();checkedReservations.set(trade.id,trade.revision);
    }
    if(member.actor===trade.maker&&trade.maker_role==="seller"&&(
      d.directFunding?.autoPairSellerMaxSats&&!d.makerBondPaired&&["withdrawing","withdrawn","refunding","refunded"].includes(trade.state)||
      d.makerConsent.command.expected_revision!=="0"&&(!cached||changed))){
      const released=await retireSale(journal,d,guard);guard();
      if(released)void s.refresh().catch(()=>{});
    }
    if(!cached||changed)members.set(trade.id,member);
    s.capture(trade,member);
    rememberSale(trade,d);
    return {member,terms:d};
  };
  async function remember(member:TradeMember){
    if(member.protocol!=="arket.market.v1"||member.coordinator?.authority!==walletNetwork.arbiter||member.coordinator.network!==NETWORK)
      throw new TradeValidationError("This saved trade belongs to another protocol or platform. Its records and reservations are retained.");
    // One receiving contract per listing. A fresh take records its generation
    // in the funding journal, even while the original backup is uploading.
    const entity=`trade:${member.id}`,saved=await recoveryRecord(keys.accountID,entity);guard();
    if(saved){
      const {payload}=decodeRecovery(keys.recovery,saved.event,saved.parts);
      const original=payload.member as TradeMember|undefined;
      if(payload.kind!=="trade"||!original||!sameRecoveryValue({...original,generation:member.generation},member))
        throw new Error("Financial trade receiving contract changed.");
    }
    const record=saved??await queueRecovery(keys.accountID,keys.recovery,entity,{kind:"trade",member},false,guard,{record:saved});
    guard();await writeMember(member);guard();
    members.set(member.id,member);
    if(record.pending)s.outbox.wake();
    return record;
  }
  async function person(member:TradeMember,appearance?:string,signedAddress?:string){
    return measured(keys.accountID,member.id,"trade persona",async()=>{
      const payoutKey=member.params.pubKey;
      let bitcoinAddress=tradeBitcoinAddress(payoutKey,CHAIN.sdk);
      if(signedAddress!==undefined&&signedAddress!==bitcoinAddress){
        // Existing offers must retain their original wallet-owned award.
        bitcoinAddress=await onchainAddress(wallet.identity);
        if(signedAddress!==bitcoinAddress)throw new TradeValidationError("The signed Bitcoin award differs from this wallet.");
      }
      const identity=escrowSigner(keys,member);
      try{
        return {actor:member.actor,key:hex(await identity.signer.xOnlyPublicKey()),chat:tradeChatPublicKey(keys,member.id),
          address:member.address,payoutKey,bitcoinAddress,...(appearance?{appearance}:{})};
      }finally{identity.raw.fill(0);}
    });
  }
  async function prepareParticipant(member:TradeMember,appearance:string,profile?:ReturnType<typeof person>){
    // Keep membership persistence inside this approval even if deriving the
    // public profile fails first.
    const [saved,identity]=await Promise.allSettled([
      remember(member),profile??person(member),
    ]);
    guard();
    if(saved.status==="rejected")throw saved.reason;
    if(identity.status==="rejected")throw identity.reason;
    return {...identity.value,appearance};
  }
  async function observedLocks(trade:TradeInput,allowRecoverable=false,batch?:SaleObservation){
    const locks=details(trade).locks;
    if(!locks.length)return [];
    const {vtxos,page}=batch?(await batch).escrow:await wallet.indexerProvider.getVtxos({outpoints:locks.map(l=>({txid:l.txid,vout:l.vout}))});
    const now={timestamp:new Date()};
    if(page&&page.current<page.total||vtxos.length!==locks.length||locks.some(l=>!vtxos.some(v=>v.txid===l.txid&&v.vout===l.vout&&v.script===l.script&&v.value===l.value&&!v.assets?.length&&(canSpendOffchain(v,now)||allowRecoverable&&canRecoverOnchain(v,now)))))
      throw new Error("Financial trade exact funding is not currently eligible.");
    return vtxos;
  }
  async function checkEscrow(trade:Trade,batch?:SaleObservation){
    // An indexer read is independent of the writer lease. Settle both before
    // leaving the financial queue, even when the indexer fails first.
    const [writer,locks]=await Promise.allSettled([
      measured(keys.accountID,trade.id,"trade writer",()=>authority(trade)),
      measured(keys.accountID,trade.id,"escrow observation",()=>observedLocks(trade,false,batch)),
    ]);
    guard();
    if(writer.status==="rejected")throw writer.reason;
    if(!writer.value)throw new Error("Financial trade is active on another device. Continue the saved operation there.");
    if(locks.status==="rejected")throw locks.reason;
    return locks.value;
  }
  async function signBatch(member:TradeMember,trade:TradeInput,sponsor?:Parameters<typeof signDisputeRefresh>[3],expiry?:number){
    const d=details(trade),next=rotationTarget(d);
    if(next){
      // A cached provider snapshot is insufficient to establish that an old
      // signer is still accepted, even when both keys are release-pinned.
      const info=await wallet.getOperatorInfo({requireLive:true});guard();
      verifySignerMigration(escrowOperator(d),info);
    }
    return signDisputeRefresh(keys,member,trade,sponsor,expiry);
  }
  function escrowExpiry(coins:Awaited<ReturnType<typeof observedLocks>>){
    const expiry=Math.min(...coins.map(c=>c.expiresAt?.getTime()??Infinity));
    return Number.isFinite(expiry)?Math.floor(expiry/1000):undefined;
  }
  function renewalDue(locks:Awaited<ReturnType<typeof observedLocks>>){
    const now=Date.now();
    return locks.some(coin=>canRecoverOnchain(coin,{timestamp:new Date(now)})||
      (coin.expiresAt?.getTime()??Infinity)<=now+ESCROW_RENEWAL_WINDOW_MS);
  }
  async function planSponsoredRenewal(trade:Trade,member:TradeMember,d:TradeDetails){
    const role=roleOf(trade,member.actor);
    const policy=escrowRenewalPolicy(trade,d,member.actor);
    if(!s.reservationsKnown()||!role||!(policy.quiet||d.dispute&&policy.eligible))
      throw new Error("Financial This trade cannot renew escrow from your wallet right now.");
    if(d.readinessProof&&!d.dispute)originalDisputeLocks(trade,d);
    const locks=await observedLocks(trade,true);guard();
    if(!rotationTarget(d)&&!renewalDue(locks))
      return null;
    const feePolicy=await connection.renewalFeePolicy();guard();
    const estimator=new Estimator(feePolicy);
    const inputs=locks.map(v=>({amount:BigInt(v.value),type:v.isSwept?"recoverable" as const:"vtxo" as const,
      weight:0,birth:v.createdAt,expiry:v.expiresAt}));
    const outputs=renewalLocks(trade,d,rotationTarget(d)).map(lock=>({amount:BigInt(lock.value),script:lock.script}));
    const base=estimator.evaluate(inputs,[],outputs,[]).satoshis,expiry=escrowExpiry(locks);
    if(base===0)return {expiry};
    if(!Number.isSafeInteger(base)||base<0)throw new Error("Financial The Ark renewal fee is unavailable.");
    const candidates=await wallet.getSpendableVtxos({genericallySpendableOnly:true,requireSynced:true,maxSyncAgeMs:0,withRecoverable:false,withUnrolled:false});guard();
    const reserved=new Set((await connection.getLockedVtxoOutpoints()).map(p=>`${p.txid}:${p.vout}`));guard();
    for(const coin of candidates){
      if(coin.assets?.length||reserved.has(`${coin.txid}:${coin.vout}`))continue;
      const script=hex(VtxoScript.decode(coin.tapTree).pkScript);
      let fee=base;
      for(let i=0;i<4;i++){
        const change=coin.value-fee;
        if(change<Number(wallet.dustAmount))break;
        const priced=estimator.evaluate([...inputs,toOffchainInputFeeParams(coin)],[],
          [...outputs,{amount:BigInt(change),script}],[]).satoshis;
        if(!Number.isSafeInteger(priced)||priced<=0)break;
        if(priced===fee){
          const [contract]=await collectContracts(wallet.contractRepository,{script});guard();
          if(!contract||!isWalletContract(contract))break;
          return {expiry,fee,change,sponsor:{coin,script,feeSats:fee} satisfies EscrowRenewalSponsor,contract};
        }
        fee=priced;
      }
    }
    throw new Error("Financial No available wallet input can cover the Ark renewal fee and change.");
  }
  function restoreReservedCommands(action:"pair_bond"|"renew_escrow",member:TradeMember,advanced?:Trade){
    return journal.reservations.recover(action,member,guard,(command,bundle)=>commandEnvelope(keys,member,command,bundle),
      advanced&&{revision:advanced.revision,reconcile:saved=>reconcileReservation(saved,advanced)});
  }
  async function sponsoredRenewal(trade:Trade,reviewID?:string){
    const requested=renewalReview;
    if(!reviewID)renewalReview=undefined;
    trade=await call<Trade>("trade",{id:trade.id});
    // memberFor authenticates the fresh terms including any dispute and ruling.
    const {member,terms:d}=await memberFor(trade);guard();
    await restoreReservedCommands("renew_escrow",member);
    const retained=await resumeBatchApproval(trade,"renew_escrow");
    if(retained)return {trade:await checkSponsoredRenewalProgress(retained)};
    const prior=d.renewal?.command;
    const paidPrior=prior&&currentEscrowRenewal(d)&&JSON.parse(prior.payload).refresh?.feeSats>0;
    if(paidPrior&&!needsFreshApproval(d)){
      if(prior.actor===member.actor){
        const saved=await read<SavedCommand>("commands",tradeCommandSlot(prior));guard();
        if(!saved?.inputsRefused)return {trade:await checkSponsoredRenewalProgress(trade)};
      }else{
        // Only the coordinator can confirm that the other wallet's paid
        // approval stopped before registration. A new quote alone cannot.
        try{return {trade:await checkSponsoredRenewalProgress(trade)};}
        catch(error){
          const {status,code}=error as {status?:number;code?:string};
          if(status!==409||code!=="renewal_fee_changed")throw error;
        }
      }
    }
    const plan=await planSponsoredRenewal(trade,member,d);guard();
    if(plan===null){
      if(reviewID)throw new Error("Financial The escrow changed. Review the payment again.");
      return {};
    }
    if(!plan.sponsor){
      if(paidPrior||needsFreshApproval(d)||!currentEscrowRenewal(d)&&(d.refreshProof||d.ruling)){
        // Replacing an already accepted payout is a separate decision from
        // keeping an open dispute funded while it awaits settlement.
        if(trade.state==="adjudicating"){
          const id=recoveryDigest({trade:trade.id,revision:trade.revision,locks:d.locks,fee:0});
          if(!reviewID)return {renewalFeeReview:{id,fee:0,change:0}};
          if(id!==reviewID)throw new Error("Financial The escrow changed. Review renewal again.");
        }else if(reviewID)throw new Error("Financial The Ark fee changed. Review renewal again.");
        const refresh=await signBatch(member,trade,undefined,plan.expiry);guard();
        trade=await post(trade,"renew_escrow",{generation:d.generation,dispute:d.dispute?.command.command_id,locks:d.locks,refresh});guard();
      }
      else if(reviewID)throw new Error("Financial The Ark fee changed. Review renewal again.");
      return {trade:await checkSponsoredRenewalProgress(trade)};
    }
    const id=recoveryDigest({trade:trade.id,revision:trade.revision,fee:plan.fee,
      change:plan.change,txid:plan.sponsor.coin.txid,vout:plan.sponsor.coin.vout,script:plan.sponsor.script});
    if(!reviewID){
      renewalReview=id;
      return {renewalFeeReview:{id,fee:plan.fee,change:plan.change}};
    }
    if(requested!==id||reviewID!==id)throw new Error("Financial The fee or wallet input changed. Review renewal again.");
    const signer=await walletContractSigner(wallet,plan.contract);guard();
    const refresh=await signBatch(member,trade,{...plan.sponsor,signer},plan.expiry);guard();
    const reserved=await connection.getLockedVtxoOutpoints();guard();
    if(reserved.some(point=>point.txid===plan.sponsor.coin.txid&&point.vout===plan.sponsor.coin.vout))
      throw new Error("Financial The wallet fee input is now reserved. Review renewal again.");
    s.beforeFunding();
    renewalReview=undefined;
    const approved=await post(trade,"renew_escrow",{generation:d.generation,dispute:d.dispute?.command.command_id,locks:d.locks,refresh});guard();
    return {trade:await checkSponsoredRenewalProgress(approved)};
  }
  async function checkSponsoredRenewalProgress(trade:Trade){
    const approval=details(trade).renewal?.command;
    const updated=await call<Trade>("trade",{id:trade.id,renewal_progress:true}),d=verifyTerms(updated);
    if(approval?.actor===tradeActor(keys,trade.id)&&JSON.parse(approval.payload).refresh?.feeSats>0&&
      d.renewal?.command.command_id===approval.command_id&&currentEscrowRenewal(d)){
      const saved=await read<SavedCommand>("commands",tradeCommandSlot(approval));guard();
      if(saved&&!saved.inputsRefused)await lookupReceipt(saved);
    }
    return updated;
  }
  async function admit(trade:Trade,purpose:"chat"|"paid"|"release"="chat"){
    const d=details(trade),dispute=!!d.dispute,partial=trade.state==="cancelling"&&d.cancellationState==="matched";
    // memberFor has authenticated the joint renewal and payment clock. They
    // open chat and allow an existing payment to be reported. They cannot
    // authorize a release or attest that it is safe to send money.
    // After renewal the verified proof replaces the original payout on the old locks.
    const awaitingPayout=!d.payout&&!d.readinessProof&&jointPaymentReady(d)&&!!d.readinessRenewal&&!!d.timingProof;
    const ready=d.payout||d.readinessProof||awaitingPayout&&purpose!=="release";
    if(purpose==="paid"&&(trade.state!=="funded"||roleOf(trade,tradeActor(keys,trade.id))!=="buyer"||!d.timingProof||!ready))throw new Error("Payment reporting requires verified payment readiness.");
    const matchedChat=purpose==="chat"&&trade.state==="matched"&&!!d.taker&&!!roleOf(trade,tradeActor(keys,trade.id));
    if(!ready&&!partial&&!dispute&&!matchedChat)throw new Error("Financial trade needs exact buyer authorization before chat.");
    // A txid does not commit PSBT signature/prevout metadata. Cache only this
    // exact authorization AND funding binding, not an altered hint with its id.
    const id=recoveryDigest({trade:trade.id,generation:d.generation,payout:d.payout,readiness:d.readinessProof,
      joint:awaitingPayout?d.readinessRenewal:undefined,locks:d.locks});
    if(admitted.has(id)){
      if(purpose==="release"||purpose==="paid"&&awaitingPayout)await observedLocks(trade);
      return admitted.get(id);
    }
    // Opening chat and delivering preapproved instructions can overlap. Share
    // only identical chat checks. A release always needs its own observation.
    const pending=purpose==="chat"&&checkingChat.get(id);
    if(pending&&sameReviewTerms(pending.trade,trade))return pending.work;
    const work=measured(keys.accountID,trade.id,"chat admission verification",async()=>{
      // Fresh Ark observation and immutable signature checks are independent.
      // Admit only after BOTH succeed; no check or recovery barrier is removed.
      const [coins]=await Promise.all([observedLocks(trade,purpose==="chat"&&Boolean(d.dispute||d.payout)),(async()=>{
        if(dispute){verifyDispute(trade,d);return;}
        if(d.payout){const plan=settlementPlan(trade,{parsed:d});validatePayoutBundle(plan,d.payout,payoutTemplate(wallet,plan),[participant(plan,"buyer",d).key]);}
        else if(d.readinessProof)originalDisputeLocks(trade,d);
        else if(partial){
          const plan=settlementPlan(trade,{outcome:"refund",parsed:d});
          validatePayoutBundle(plan,JSON.parse(d.cancellation!.command.payload).payout,payoutTemplate(wallet,plan),[]);
        }
      })()]);
      guard();
      // A chat can also open against recoverable coins. Only date an exact,
      // spendable pair with a checked payout or verified renewal chain.
      const timestamp=new Date();
      return !dispute&&(d.payout||d.readinessProof)&&coins.length===2&&coins.every(v=>canSpendOffchain(v,{timestamp}))
        ?{at:timestamp.getTime(),expiresAt:escrowExpiry(coins)}:undefined;
    });
    if(purpose==="chat")checkingChat.set(id,{trade,work});
    try{
      const checked=await work;
      admitted.set(id,checked);
      return checked;
    }finally{
      if(checkingChat.get(id)?.work===work)checkingChat.delete(id);
    }
  }
  async function admitStanding(id:string){
    const actor=tradeActor(keys,id);
    try{return await s.standing.admit(id,actor);}
    catch(error){
      if(!(error instanceof StandingClosurePending))throw error;
      // A new offer can race the background replay of the previous trade's receipt.
      // Reconcile that exact closure before generating the next admission proof.
      await claimStanding(await call<Trade>("trade",{id:error.trade}));
      guard();
      return s.standing.admit(id,actor);
    }
  }
  async function recoverPublishStanding(){
    const owner=s.standing;
    let expected=await owner.checkpoint();guard();
    // A previous trade can close the window between signing and admission.
    // Finish only that claim before deciding whether archive recovery is needed.
    const closing=expected.window?.closing;
    if(closing){
      for(const [key,claim] of claims)if(key.startsWith(closing.trade+":"))await claim;
      guard();expected=await owner.checkpoint();guard();
    }
    if(!expected.window)return true;
    if(!s.archiveStanding)return false;
    return findStandingCheckpoint(keys,walletNetwork.arbiter,s.archiveStanding,async(binding,checkpoint)=>{
      const scope=await owner.statusProof(binding.trade_id,binding.actor,checkpoint);guard();
      if(!scope)return;
      const status=await call<WindowStatus|null>("trade",{id:binding.trade_id,standing_actor:binding.actor,standing_window:scope.proof});
      if(!status)return;
      const source=status.closed?verifiedStandingClosure(status):checkpoint;
      if(!source)throw new Error("The saved reputation closure is unavailable.");
      if(status.closed){
        const closure=await owner.statusProof(binding.trade_id,binding.actor,source);
        if(closure?.generation!==scope.generation)throw new Error("The saved reputation receipt belongs to another window.");
      }
      guard();const recovered=await owner.recoverAdmission(expected,source,status);guard();
      return recovered;
    },guard);
  }
  async function publish(trade:Trade,member:TradeMember,autoPairLimitSats?:string,deferSale?:boolean){
    const submit=()=>{
      const saved=savedMakerDeposit(journal,member,{autoPairLimitSats,deferSale});
      return funding(trade,member,saved,autoPairLimitSats,deferSale);
    };
    try{return await submit();}
    catch(error){
      if(!(error instanceof FundingAdmissionRefused)||!commandConflict(error.cause,"standing_admission"))throw error;
      if(!error.retired)throw new FinancialPending("Checking your saved deposit. Check progress before continuing.");
    }
    // The coordinator refused the first admission before any Ark submission.
    // Continue this approval once, only against the exact reviewed draft.
    const recoveryNeeded=()=>new PublishRefusal({kind:"recovery"},"Open backup & recovery to check the wallet records for this offer.");
    let recovered:boolean;
    try{recovered=await recoverPublishStanding();}
    catch{guard();throw new PublishRefusal({kind:"wallet"},"Couldn’t finish checking your offer. Try again.");}
    if(!recovered)throw recoveryNeeded();
    const current=await call<Trade>("trade",{id:trade.id});guard();verifyTerms(current);
    if(current.id!==trade.id||BigInt(current.revision)<BigInt(trade.revision))
      throw new WalletRefusal("Couldn’t verify the current offer. Reopen the trade to check its terms.");
    if(current.state!=="draft"||current.revision!==trade.revision||inactiveDraft(current)||
      details(current).generation!==member.generation||details(current).makerConsent.signature!==details(trade).makerConsent.signature)return current;
    try{return await submit();}
    catch(error){
      if(error instanceof FundingAdmissionRefused&&commandConflict(error.cause,"standing_admission")&&error.retired)throw recoveryNeeded();
      throw error;
    }
  }
  function stageWriterCommand(trade:Trade,action:"funding"|"publish"|"prepared"|"complete",payload:unknown,revision=trade.revision,archived?:ArchivedPayout){
    const packed=tradeCommandPayload(payload);
    return saveCommand({...trade,revision},action,payload,packed,tradeCommandSlot({trade_id:trade.id,action,expected_revision:revision,payload:packed}),{archived});
  }
  // Only the approved contribution's own batch can change its progress.
  function renewalProgress(intent:"publish"|"match",id:string){
    return (active:boolean)=>emitProgress(intent,id,{funding:true,
      stage:active?"Renewing your Ark funds…":tradeProgressText[intent]});
  }
  async function funding(trade:Trade,member:TradeMember,savedOperation?:FinancialOperation,autoPairLimitSats?:string,deferSale?:boolean){
    return measured(keys.accountID,trade.id,"publish funding",async()=>{
    guard();s.beforeFunding();
    if(!savedOperation&&trade.state==="draft"&&details(trade).operator!==walletNetwork.signer.slice(2))
      throw new WalletRefusal("Ark changed its signing key. Create a new offer.");
    emitProgress("publish",trade,{funding:true});
    let reserved:Trade|undefined,publication:Promise<Trade>|undefined,historyDelayed=false;
    let listing:SavedCommand|undefined,receipt:Receipt|undefined;
    let deposit:ReturnType<typeof makerDeposit>|undefined;
    function approvedDeposit(id:string,saved:SubmitRecord){
      // Resuming can replace the journal record, never the approved transaction.
      if(deposit?.submit===saved&&deposit.payload.operation===id)return deposit;
      const approved=makerDeposit(member,id,saved);
      if(deposit&&!sameRecoveryValue(approved.payload,deposit.payload))
        throw new TradeValidationError("The saved deposit no longer matches the approved offer.");
      deposit=approved;
      return approved;
    }
    const execution={
      async funding(id:string,saved:SubmitRecord):Promise<ReservationAuthorization|void>{
        const approved=approvedDeposit(id,saved);
        const current=savedOperation?await call<Trade>("trade",{id:trade.id}):trade;
        guard();
        const state=approved.state(current,verifyTerms(current));
        if(state==="reserved"||state==="published"){
          reserved=current;
          return;
        }
        if(state!=="draft")
          throw new FinancialPending("Check the saved deposit before continuing this offer.");
        let command=savedOperation&&approved.payload.offlinePairing?await approved.pendingCommand("funding",guard):undefined;
        if(!command){
          guard();
          const offlineGrant=approved.payload.offlinePairing&&!saved.funding?.deferSale
            ?await (await import("./offline-pairing-approval")).approveOfflinePairing(wallet,keys,saved,approved.payload.locks)
            :undefined;
          guard();
          command=await stageWriterCommand(current,"funding",offlineGrant?{...approved.payload,offlineGrant}:approved.payload);
        }
        // Signed funding may settle before the wallet gets a reply. Authorize
        // publication for the exact next revision in the same request.
        if(financialPSBT(saved.request.checkpointTxs[0]).getInput(0).tapScriptSig?.length)
          listing=await stageWriterCommand(current,"publish",approved.payload,String(BigInt(current.revision)+1n));
        guard();
        emitProgress("publish",trade.id,{stage:"Locking your deposit…",milestone:"prepared",depositID:id,funding:true});
        return {
          commands:{preparation:command.signed,completion:listing?.signed},
          async receive({preparation,submission,recovery,completion,completionRecovery}){
            guard();
            verifyCoordinatorReceipt(command.signed.recovery!,recovery??null);
            if(listing)verifyCoordinatorReceipt(listing.signed.recovery!,completionRecovery??null);
            if(!preparation||submission?.arkTxid!==id)
              throw new TradeValidationError("The exact deposit reservation or submission receipt is missing.");
            reserved=(await saveReceipt(command,preparation)).trade;
            receipt=completion;
            onReceipt(reserved);
            return submission;
          },
          async refused(error,attempt){
            guard();
            if(error.code==="revision_changed"){
              const latest=await call<Trade>("trade",{id:trade.id}),evidence=verifyTerms(latest);
              if(evidence.funding?.[member.actor]?.operation===id||evidence.locks.some(lock=>lock.txid===id))throw error;
            }
            const record=await recoveryRecord(keys.accountID,`financial:${id}:submit`);
            if(!record)throw error;
            // Commit the input decision first. A restart can retire a pending
            // command from this record, never infer a refusal from the reverse.
            await journal.refuseAdmission(id,saved,record,guard,attempt);
            if(listing)await retireRefusedContribution(listing);
            if(!await retireRefusedContribution(command))throw error;
            const refusal=new FundingAdmissionRefused(new SavedCommandRefusal(error.status,error.code,error.message),guard);
            refusal.retired=true;
            throw refusal;
          },
        };
      },
      async finalizing(id:string,saved:SubmitRecord):Promise<FinalizationAuthorization|void>{
        guard();
        emitProgress("publish",trade.id,{stage:"Confirming your deposit…",milestone:"submitted",depositID:id,funding:true});
        if(!reserved||deposit?.payload.operation!==id)throw new FinancialPending("Check the deposit reservation before publishing.");
        if(reserved.state!=="draft")return;
        // A two-step operator reuses the exact publication already authorized.
        const command=listing??=await stageWriterCommand(reserved,"publish",approvedDeposit(id,saved).payload);
        guard();
        return {
          commands:{completion:command.signed},
          async receive(result){
            guard();
            verifyCoordinatorReceipt(command.signed.recovery!,result.recovery??null);
            receipt=result.completion;
          },
        };
      },
    };
    async function observed(id:string){
      guard();
      // The SDK may have replaced the operation while resuming it.
      const operation=journal.operations.get(id),submit=operation?.stages.get("submit");
      if(!operation)throw new Error("Financial trade funding record is missing.");
      if(operation.status!=="observed")throw new Error("Financial trade must observe the exact saved contribution before cancellation or refund.");
      if(submit?.stage!=="submit")throw new Error("Financial trade contribution is missing.");
      const approved=approvedDeposit(id,submit);
      emitProgress("publish",trade.id,{stage:"Deposit locked. Publishing…",milestone:"deposit",depositID:id});
      return measured(keys.accountID,trade.id,"notify exact funding",async()=>{
        if(listing&&receipt)return (await saveReceipt(listing,receipt)).trade;
        // A lost reply can only resume the original signed notification.
        const saved=listing??await approved.pendingCommand("publish",guard);
        guard();
        if(saved){
          await grant(trade.id);
          return (await sendReceipt(saved)).trade;
        }
        // Observation can finish before the SDK invokes either writer hook.
        let base=reserved&&BigInt(reserved.revision)>BigInt(trade.revision)?reserved:trade;
        let state=approved.state(base);
        if(state!=="reserved"&&state!=="published"){
          base=await call<Trade>("trade",{id:trade.id});
          state=approved.state(base,verifyTerms(base));
        }
        if(state==="published")return base;
        if(state!=="reserved")throw new FinancialPending("The saved contribution no longer matches the trade's exact funding reservation.");
        return post(base,"publish",approved.payload);
      });
    }
    if(!savedOperation){
      requireIdle(trade);
      const freshDraft=trade.state==="draft"&&member.actor===trade.maker;
      const id=await connection.fundTrade(member,trade,()=>admitStanding(trade.id),{...execution,
        autoPairLimitSats,deferSale,renewing:renewalProgress("publish",trade.id),
        async authorize(){
          if(!await authority(trade,undefined,freshDraft?"fresh":undefined))
            throw new WalletRefusal("This device couldn’t take control of the offer. Check for a pending deposit on the device that started it before trying again.");
        },
        observed(operation){
          // Verify the listing receipt while the SDK updates local history.
          publication??=observed(operation);
          void publication.catch(()=>{});
        },
      }).catch(error=>{
        if(!publication)throw error;
        // A local SDK history write can fail after a verified deposit.
        // Preserve the actual outcome of the already dispatched command.
        historyDelayed=true;
      });
      if(!publication){
        if(!id)throw new TradeValidationError("The saved deposit operation is missing.");
        publication=observed(id);
      }
    }else{
      const id=savedOperation.id;
      if(savedOperation.status==="uncertain"){
        if(!await authority(trade,id))throw new WalletRefusal("Continue this trade’s saved deposit on the device that started it.");
        await connection.resume(id,execution);
      }
      publication=observed(id);
    }
    const result=await publication;
    guard();emitProgress("publish",result,{stage:result.state==="listed"?"Offer published":"Offer wasn’t published. Your deposit is still locked.",pending:false,
      error:historyDelayed?"Your wallet history couldn’t update. Reopen your wallet to refresh it.":undefined});
    void s.refresh().catch(()=>{});return result;
    });
  }
  async function prepareTakeContribution(id:string,saved:SubmitRecord,onTakeSaved?:(take:SavedTake,created:boolean)=>void,choice?:InstructionChoice,expiry?:number){
    if(!saved.funding||saved.funding.snapshot.state!=="listed"||saved.funding.member.id!==saved.funding.snapshot.id)
      throw new Error("Financial trade funding needs its exact saved request.");
    const locks=contributionLocks(id,saved);
    const funding=saved.funding;
    fees.observe(funding.snapshot);
    const candidate=funding.snapshot,member=funding.member,d=details(candidate),role=roleOf(candidate,member.actor);
    if(!d.taker||!d.directFunding||!d.acceptedRate||!role||!funding.standing)
      throw new Error("Financial direct take is missing its saved review.");
    let {take:exact}=await pendingTakeFor(candidate.id,member.actor,{operation:id});
    let created=false;
    if(!exact){
      // A new take reaches this saved snapshot only after explicit acceptance in action().
      const {payout,joint,permissions}=await signTakePermissions(wallet,keys,funding,locks,expiry);
      guard();
      const payload={person:d.taker,principal:candidate.principal_sats,fiat:candidate.fiat_minor,currency:candidate.fiat_currency,
        paymentMethod:d.paymentMethod,paymentOptions:d.paymentOptions,latestMatchAt:d.latestMatchAt,swift:d.swift,reserve:d.reserve,publicDuration:d.publicDuration,rate:d.acceptedRate,premiumBps:d.premiumBps??0,
        policy:POLICY,economics:candidate.economics,directFunding:d.directFunding,
        acceptedDescription:d.contractDescription?d.makerConsent.signature:undefined,standing:funding.standing,generation:d.generation,locks,operation:id,
        take:{accountBinding:takeAccountBinding(keys.coordinationPublicKey,candidate.id,d.generation),role,rail:"ark",returnAddress:member.address,joint},
        payout,...permissions};
      const packed=tradeCommandPayload(payload);
      const command=await saveCommand(candidate,"match",payload,packed,tradeCommandSlot({trade_id:candidate.id,action:"match",expected_revision:candidate.revision,payload:packed}),{onCreated:()=>{created=true;}});
      exact=savedTake(command);
      if(!exact||exact.operation!==id)throw new TradeValidationError("Recover the exact take submission before continuing.");
    }
    // The reply to prepare can be lost too. Recovery starts with a status
    // read and still requires the same admission receipt and writer fence.
    checkReservations();onTakeSaved?.(exact,created);
    const {signed}=exact.saved;
    if(choice)await s.instructions!.stage(candidate,signed.command.command_id,choice);
    const acquired=await writerFor(candidate).prepareTake(id,created,async claim=>{
      checkReservations();
      async function prepare(proof?:components["schemas"]["SessionProof"]){
        checkReservations();
        const receipt=await call<components["schemas"]["TakePreparation"]>("take",{phase:"prepare",signed,claim,grant:proof});
        verifyCoordinatorReceipt(signed.recovery!,receipt.signature);
        checkReservations();
        return receipt;
      }
      try{
        // The persona proof belongs to this session, never to the saved
        // command. Already granted sessions and recovery use ordinary prepare.
        let receipt:components["schemas"]["TakePreparation"]|undefined;
        await grant(candidate.id,created?async proof=>{receipt=await prepare(proof);}:undefined);
        return receipt??await prepare();
      }catch(error){
        if(error instanceof ServiceError&&error.status===409&&error.code==="take_admission")
          throw new FundingAdmissionRefused(error,guard);
        throw error;
      }
    });
    if(!acquired)throw new TradeValidationError("Continue the exact take on its active device.");
    guard();
  }
  async function settleFunding(trade:Trade,member:TradeMember,d=details(trade)){
    const activeLocks=originalDisputeLocks(trade,d);
    const pending=d.funding?.[member.actor]?.operation;
    if(pending&&!journal.operations.has(pending)){
      // An observed contribution no longer needs an input reservation, but its
      // market notification can still be interrupted. Load only that exact ID.
      const saved=await journal.saved(pending,"submit");guard();
      if(saved?.stage!=="submit"||saved.protocol!=="arket.market.v1"||!saved.funding||
        saved.funding.member.id!==trade.id||saved.funding.member.actor!==member.actor||
        saved.funding.member.generation!==d.generation||financialPSBT(saved.request.signedArkTx).id!==pending)
        throw new Error("Financial restore this trade's exact saved contribution before continuing.");
      await journal.prepareFunding(saved.request,saved.funding);guard();
    }
    const deposit=savedMakerDeposit(journal,member);
    if(deposit&&!activeLocks.some(l=>l.role==="maker_bond"&&l.txid===deposit.id&&l.vout===0)){
      const source=d.makerBondPaired?pairingEvidence(trade,d)?.publication:undefined;
      if(source?.txid!==deposit.id||source.vout!==0)return funding(trade,member,deposit);
    }
    return trade;
  }
  async function* stillPending(ids:string[]){
    for(const id of ids){
      const saved=await read<SavedCommand>("commands",id);
      guard();
      if(saved?.status==="pending")yield saved;
    }
  }

  type TakeStatus=components["schemas"]["TakeStatus"];
  class AwaitingCoordinatorMatch extends FinancialPending {}
  const decisions=takeDecisions(guard);
  const confirmingMatch={stage:"Funds locked. Confirming the match…",milestone:"contribution"} as const;
  function takeStatus(saved:SavedCommand,reconciling?:Promise<unknown>,accepted?:(trade:Trade)=>void){
    const request=takeStatusRequest(saved.signed);
    return decisions.status(saved,async signal=>{
      const status=await call<TakeStatus>("take",request,signal);
      if(!status||!["matched","unknown","refused","prepared","return_authorized"].includes(status.state))
        throw new TradeValidationError("The coordinator returned an unknown decision for this offer. Check the trade before continuing.");
      return status;
    },reconciling,accepted);
  }
  async function finishTake({saved,operation,payout}:SavedTake,observedTrade?:Trade,createdHere=false):Promise<Trade>{
    const command=saved.signed.command;
    return exclusive(`arket.take:${keys.accountID}:${operation}`,async()=>{
      guard();
      const fresh=createdHere&&journal.operations.get(operation)?.status==="observed"&&!saved.transport&&!saved.signed.take_observation;
      const confirmed=observedTrade&&matchingTakeTerms(observedTrade,saved);
      let decision:TakeDecision|undefined;
      if(!fresh){
        const latest=await read<SavedCommand>("commands",saved.id);guard();
        if(!latest||latest.signed.signature!==saved.signed.signature||!sameSignedFields(latest.signed.command,command))
          throw new FinancialPending("The saved Take changed. Reopen its current recovery record.");
        if(latest.status==="done"&&latest.receipt){
          verifyMatchReceipt(latest,latest.receipt);
          return confirmed&&BigInt(observedTrade.revision)>=BigInt(latest.receipt.trade.revision)?observedTrade:latest.receipt.trade;
        }
        if(latest.status!=="pending")throw new FinancialPending("This Take has already finished.");
        saved=latest;
        await grant(command.trade_id);
        decision=await takeStatus(saved);
        guard();
        if(decision.state==="matched"){
          if(!confirmed){
            await memberFor(decision.receipt.trade);guard();
            emitProgress("match",decision.receipt.trade,{stage:"Offer accepted",pending:false});
          }
          return confirmed&&BigInt(observedTrade.revision)>=BigInt(decision.receipt.trade.revision)?observedTrade:decision.receipt.trade;
        }
        if(confirmed)return observedTrade;
      }
      if(observedTrade&&await retireRefusedTake(saved))return observedTrade;
      const submit=journal.operations.get(operation)?.stages.get("submit")??await journal.saved(operation,"submit");
      guard();
      const funding=submit?.stage==="submit"?submit.funding:undefined;
      // A known refusal must retire the exact pending command before the
      // checks that authorize continued funding.
      if(!observedTrade&&funding?.snapshot.state==="listed"&&await retireRefusedTake(saved))
        return funding.snapshot;
      if(submit?.stage!=="submit"||funding?.snapshot.state!=="listed"||funding.member.id!==command.trade_id||
        funding.member.actor!==command.actor||funding.snapshot.revision!==command.expected_revision||
        financialPSBT(submit.request.signedArkTx).id!==operation)
        throw new TradeValidationError("Recover the exact take submission before continuing.");
      const {member,snapshot}=funding;
      const trade=observedTrade??snapshot;
      if(trade.id!==command.trade_id)throw new TradeValidationError("Recover the exact take submission before continuing.");
      if(decision?.state==="refused"){
        const phase=await journal.phase(operation,"submit");guard();
        if(phase.record&&funding.joint){
          await journal.refuseJoint(operation,submit,phase.record,guard);
          await retireRefusedTake(saved);
          return trade;
        }
        if(phase.record?.dispatch?.state==="prepared"&&!phase.record.dispatch.response){
          await journal.refuseAdmission(operation,submit,phase.record,guard);
          await retireRefusedTake(saved);
          return trade;
        }
        // Restored or attempted dispatch needs independent evidence before releasing inputs.
        if(!await journal.observe(operation,observeArkFinalization,guard))
          throw new FinancialPending("Checking the exact contribution after its admission refusal.");
      }
      if(fresh){
        emitProgress("match",trade.id,confirmingMatch);
        await grant(trade.id);
      }
      let accepted:Trade|undefined,releaseIdleWriter:(()=>Promise<unknown>)|undefined;
      function showMatch(match:Trade){
        guard();verifyTerms(match);
        s.capture(match,member);
        accepted=match;
        emitProgress("match",match,{stage:"Offer accepted",pending:false});
      }
      try{
        // A known winner or saved batch already explains why this wallet is
        // checking the return. Replaying the funding phase could stall a
        // restored payer whose local finalize reply was lost.
        const returning=decision?.state==="return_authorized"||decision?.otherWinner||saved.takeRefresh||trade.taker&&trade.taker!==member.actor;
        if(!returning){
          if(!fresh&&!await journal.observe(operation,observeArkFinalization,guard)){
            const local=await journal.phase(operation,"submit");guard();
            // A prepared take must repeat its exact admission before it has
            // a writer. An attempted take resumes only its saved operation.
            if(local.record?.dispatch?.state!=="prepared"&&!await authority(snapshot,operation,"take"))
              throw new FinancialPending("Checking your saved contribution. Your funds remain reserved.");
            try{await connection.resume(operation,takeExecution());}catch(error){
              if(await retireRefusedTake(saved))return trade;
              throw error;
            }
            guard();
            if(!await journal.observe(operation,observeArkFinalization,guard))
              throw new FinancialPending("Checking your saved contribution. Your funds remain reserved.");
          }
          if(!fresh)emitProgress("match",trade.id,confirmingMatch);
          const observed=writerFor(snapshot).observedTake(operation,submit.request);
          if(!fresh){await observed;guard();}
          // A verified, saved win opens the room. Reconcile the writer before
          // releasing its lease or attempting any subsequent financial work.
          decision=await takeStatus(saved,fresh?observed:undefined,showMatch);
          releaseIdleWriter=await observed;
          guard();
          if(decision.state==="unknown"||decision.state==="refused"){
            throw new FinancialPending("Checking the original Take admission.");
          }else if(decision.state==="prepared"&&!decision.otherWinner&&decision.awaitingMatch){
            void releaseIdleWriter?.().catch(()=>{});
            throw new AwaitingCoordinatorMatch("Waiting for the coordinator to observe the funded Take.");
          }
        }
      }catch(error){
        if(accepted||!["revision_changed","take_expired","offer_expired","trade_state","take_unobserved"].includes((error as {code?:string}).code??""))throw error;
      }
      if(accepted){
        // Match does not need an idle lease to expire. Start release only
        // after a verified win; a losing take can reuse its owned lease for
        // the exact return. The server rechecks the fence and idle state.
        void releaseIdleWriter?.().catch(()=>{});
        return accepted;
      }
      await recoverTakeReturn(saved,operation,submit,payout,decision);
      return trade;
    });
  }

  // All return routes spend only this take's original contribution. A
  // coordinator authorization alone never retires the pending command.
  async function recoverTakeReturn(saved:SavedCommand,operation:string,submit:SubmitRecord,payout:Payout|undefined,decision?:TakeStatus){
    if(!payout||!submit.funding)throw new TradeValidationError("Recover the exact take return before continuing.");
    const {member,snapshot}=submit.funding;
    const joint=submit.funding.joint;
    if(joint){
      if(decision?.state!=="return_authorized")throw new AwaitingCoordinatorMatch("Checking the joint lock.");
      const take:components["schemas"]["TakeTerms"]=JSON.parse(saved.signed.command.payload).take;
      if(!take?.joint||!verifiedTraderCommandBytes(snapshot.id,saved.signed))
        throw new TradeValidationError("Recover the original joint return approval.");
      payout=take.joint.refund;
    }
    const refund=financialPSBT(payout.signedArkTx),returnID=refund.id,expected=refund.getOutput(joint?1:0);
    const amount=sats(String(expected.amount));
    const locks=contributionLocks(operation,submit);
    const plan=settlementPlan(snapshot,{locks:joint?[jointMakerBond(snapshot,locks[0]),...locks]:locks,
      ...(joint&&{parsed:{...details(snapshot),makerBondPaired:true}}),outcome:"early_refund",executor:roleOf(snapshot,member.actor)});
    const approval=decision?.state==="return_authorized"?decision:undefined;
    const observed=()=>journal.observe(returnID,observeArkFinalization,guard);

    async function requiresBatch(){
      const coins=await observedLocks(plan,true);guard();
      return coins.some(coin=>canRecoverOnchain(coin,{timestamp:new Date()}));
    }
    async function ordinaryReturn(approved?:Payout){
      if(approved&&financialPSBT(approved.signedArkTx).id!==returnID)throw new TradeValidationError("The platform returned a different take payout.");
      // A restored writer can still be fenced to the original funding.
      // Join its exact observation before asking for the refund fence.
      if(journal.operations.get(operation)?.status==="uncertain")
        await journal.observe(operation,observeArkFinalization,guard);
      if(!await authority(snapshot,returnID))throw new TradeValidationError("Continue the saved return on its active device.");
      if(approved)await connection.tradePayout(member,snapshot,approved,operation);
      else await connection.resume(returnID);
      if(!await observed())throw new TradeValidationError("Waiting for the exact Ark return.");
    }
    async function observeBatch({returned,commitment}:components["schemas"]["TakeBatchReceipt"]){
      if(!/^[0-9a-f]{64}$/.test(returned)||!/^[0-9a-f]{64}$/.test(commitment))throw new TradeValidationError("The wallet couldn’t verify the batch return receipt.");
      const {vtxos,page}=await wallet.indexerProvider.getVtxos({outpoints:[...locks.map(({txid,vout})=>({txid,vout})),{txid:returned,vout:0}]});
      guard();
      if(page&&page.current<page.total||vtxos.length!==locks.length+1||
        !locks.every(l=>vtxos.some(v=>v.txid===l.txid&&v.vout===l.vout&&v.script===l.script&&v.value===l.value&&v.settledBy===commitment))||
        !vtxos.some(v=>v.txid===returned&&v.vout===0&&v.script===hex(expected.script!)&&BigInt(v.value)===expected.amount&&!v.assets?.length&&v.commitmentTxIds?.includes(commitment)))
        throw new TradeValidationError("Waiting for the original batch return.");
    }
    async function requestReturn(){
      const request=()=>call<Payout|components["schemas"]["TakeBatchReceipt"]>("take",{
        phase:"return",signed:saved.signed,...(saved.takeRefresh?{refresh:saved.takeRefresh}:{})});
      try{return await request();}
      catch(error){
        if((error as {code?:string}).code!=="take_batch_required"||saved.takeRefresh||!await requiresBatch())throw error;
        saved={...saved,takeRefresh:await signBatch(member,plan)};
        await writeCommand(saved,guard);guard();
        return request();
      }
    }
    async function settle(){
      if(await observed())return;
      emitProgress("return",snapshot.id,{stage:`Returning your ${amount} sats…`,funding:true,takeRecovery:"returning"});
      if(!joint&&approval?.batch)return observeBatch(approval.batch);
      if(joint||approval?.otherWinner&&!approval.payout&&!approval.refresh&&!saved.takeRefresh&&JSON.parse(saved.signed.command.payload).returnIfOutbid===true){
        // The coordinator owns dispatch. Verify the original wallet-approved
        // refund and its Ark outputs independently, even after a restart.
        const {operator,taker}=details(snapshot),reader=wallet.indexerProvider;
        if(!payout||!taker||!verifiedTraderCommandBytes(snapshot.id,saved.signed))
          throw new TradeValidationError("Recover the exact take return before continuing.");
        validatePayoutBundle(plan,payout,joint?jointRefundTemplate(wallet,snapshot,locks):takeReturnTemplate(wallet,snapshot,member.actor,locks),[taker.key]);
        if(journal.operations.get(operation)?.status==="uncertain")
          await journal.observe(operation,observeArkFinalization,guard);
        const request=withholdCheckpoints(payout);
        const response=await indexedSubmission(reader,parseSubmit(request),operator,guard);
        if(!await finalizationObserved(reader,request,response,operator))throw new FinancialPending("Waiting for the exact Ark return.");
        guard();return;
      }
      if(!saved.takeRefresh&&!approval?.refresh){
        const retained=await journal.saved(returnID,"submit");guard();
        if(retained){
          try{return await ordinaryReturn();}
          catch(error){if(!await requiresBatch())throw error;}
        }else if(approval?.payout&&!await requiresBatch())return ordinaryReturn(approval.payout);
      }
      const result=await requestReturn();
      return "returned" in result?observeBatch(result):ordinaryReturn(result);
    }
    await settle();
    await writeCommand({...saved,status:"rejected"},guard);guard();
    emitProgress("return",snapshot.id,{stage:`This offer was unavailable. Your ${amount} sats have been returned.`,pending:false,takeRecovery:"returned"});
    void s.refresh().catch(()=>{});
  }
  async function retireRefusedTake(saved:SavedCommand){
    if(!await retireRefusedContribution(saved))return false;
    emitProgress("match",saved.signed.command.trade_id,{stage:"Offer not accepted. No funds were sent.",pending:false,takeRecovery:"refused"});
    void s.refresh().catch(()=>{});
    return true;
  }
  const accepting=new Set<string>();
  const pendingTakeRecovery=new Map<string,number>();
  let scanTakeRecovery=false;
  let takeRecoveryPass:Promise<void>|undefined;
  let takeRecoveryWake=false;
  const delayedTakes=new Map<string,ReturnType<typeof setTimeout>>();
  function queueSavedTake(id:string){
    if(!delayedTakes.has(id)&&!pendingTakeRecovery.has(id))pendingTakeRecovery.set(id,2_000);
  }
  function checkingTake(saved:SavedCommand,error:unknown){
    const id=saved.signed.command.trade_id;
    const refund=saved.takeRefresh||s.currentProgress?.(id)?.takeRecovery==="returning";
    const status=!refund&&error instanceof AwaitingCoordinatorMatch?confirmingMatch:
      {stage:refund?"Checking your refund…":"Checking your saved contribution…"};
    emitProgress(refund?"return":"match",id,{...status,funding:true,takeRecovery:refund?"returning":"checking"});
  }
  function recoverTakes(local?:string[]){
    if(closed)return;
    if(local)for(const id of local)queueSavedTake(id);
    else scanTakeRecovery=true;
    wakeTakeRecovery();
  }
  function wakeTakeRecovery(){
    if(closed||!scanTakeRecovery&&!pendingTakeRecovery.size)return;
    if(takeRecoveryPass){takeRecoveryWake=true;return;}
    takeRecoveryPass=Promise.resolve().then(async()=>{
      while(!closed&&(scanTakeRecovery||pendingTakeRecovery.size)){
        if(scanTakeRecovery){
          scanTakeRecovery=false;
          for await(const saved of pendingCommands<SavedCommand>({action:"match"})){
            guard();
            const {takeID}=discoverMatch(saved),command=saved.signed.command;
            try{
              if(takeID&&command.actor===tradeActor(keys,command.trade_id))queueSavedTake(takeID);
            }catch{/* An unreadable identity cannot admit a take. */}
          }
        }
        for(const [id,delay] of pendingTakeRecovery){
          const admitted=await s.enqueueTradeWork(async()=>{
            let saved:SavedCommand|undefined;
            guard();
            try{
              saved=await read<SavedCommand>("commands",id);
              guard();
              if(saved?.status!=="pending")return;
              const command=saved.signed.command;
              if(accepting.has(command.trade_id)||command.actor!==tradeActor(keys,command.trade_id))return;
              const take=savedTake(saved);
              if(take)await finishTake(take);
            }catch(error){
              if(!closed&&saved)checkingTake(saved,error);
              // A transient failure during restore should not add a minute
              // to a refund. Back off per saved command across repeated scans.
              const waiting=error instanceof AwaitingCoordinatorMatch;
              if(!closed&&!delayedTakes.has(id))delayedTakes.set(id,setTimeout(()=>{
                delayedTakes.delete(id);
                pendingTakeRecovery.set(id,waiting?2_000:Math.min(delay*2,60_000));
                wakeTakeRecovery();
              },waiting?4_000:delay));
            }
          });
          if(!admitted||closed)return;
          pendingTakeRecovery.delete(id);
        }
      }
    }).catch(()=>{}).finally(()=>{
      takeRecoveryPass=undefined;
      if(takeRecoveryWake){takeRecoveryWake=false;wakeTakeRecovery();}
    });
  }
  // The signed completion can only record this operation after observation.
  // Its revision is the next one only when we also commit a new preparation.
  async function authorizePayout(id:string,snapshot:Trade,approved:Trade|undefined,
    result:PayoutResult,submitEvent?:string):Promise<FinalizationAuthorization>{
    const [plan,phase]=await Promise.all([ready(id,snapshot,approved),
      details(snapshot).outcome==="withdrawal"?undefined:journal.phase(id,"finalize")]);
    guard();
    const current=plan.trade,d=plan.details;
    const actor=tradeActor(keys,current.id),generation=d.generation;
    let pending:Promise<SavedCommand>|undefined;
    if(d.outcome!=="withdrawal"){
      const final=phase?.value;
      if(final?.stage!=="finalize"||final.request.arkTxid!==id)throw new Error("Financial trade finalization checkpoint is missing.");
      const preparation={response:final.response,checkpoints:final.request.finalCheckpointTxs};
      verifyPayoutPreparation(wallet,plan,preparation);
      if(d.preparation){
        if(!sameRecoveryValue(d.preparation,preparation))throw new Error("Financial stored payout preparation differs from the exact saved finalization.");
      }else{
        const archived=approved&&submitEvent&&phase?.record?{submitEvent,final:phase.record}:undefined;
        pending=stageWriterCommand(current,"prepared",{generation,operation:id,preparation},current.revision,archived);
      }
      if(current.revision!==snapshot.revision)emitProgress(payoutIntent(d),current);
    }
    const revision=pending?String(BigInt(current.revision)+1n):current.revision;
    const [prep,complete]=await Promise.all([pending,stageWriterCommand(current,"complete",{generation,operation:id},revision)]);
    guard();
    if(complete.signed.command.actor!==actor||prep&&(!prep.signed.recovery||prep.signed.command.actor!==actor))
      throw new Error("Financial payout authorization belongs to another wallet.");
    return {
      commands:{preparation:prep?.signed,completion:complete.signed},
      receive:async receipts=>{
        guard();
        if(prep){
          verifyCoordinatorReceipt(prep.signed.recovery!,receipts.recovery??null);
          if(!receipts.preparation)throw new TradeValidationError("Missing payout preparation receipt.");
          result.prepared=(await saveReceipt(prep,receipts.preparation)).trade;
        }
        // The wallet must independently observe every output before accepting
        // the trade transition, even if both coordinator receipts arrived.
        const receipt=receipts.completion;
        if(receipt)result.complete=async()=>{
          guard();
          return (await saveReceipt(complete,receipt)).trade;
        };
      }
    };
  }
  function recoverRecipient(trade:Trade){
    return recoverRecipientPayouts(wallet,trade,tradeActor(keys,trade.id),journal,{
      member:async()=>(await memberFor(trade)).member,
      destination:()=>onchainAddress(wallet.identity),
      observe:async id=>{
        const observed=await journal.observe(id,observeArkFinalization,guard);guard();
        if(observed)void s.refresh().catch(()=>{});
      },
      current:guard,
    });
  }
  async function ready(id:string,value:TradeInput,approved?:Trade){
    const initial=settlementPlan(value),snapshot=initial.trade,original=initial.details;
    let current=approved??await call<Trade>("trade",{id:snapshot.id}),d=details(current);
    if(current.id!==snapshot.id||d.generation!==original.generation)
      throw new Error("Financial payout belongs to a different trade or generation. Retain the exact operation.");
    verifyTerms(current);
    if(original.outcome==="early_refund"){
      const actor=tradeActor(keys,snapshot.id),plan=settlementPlan(current,{outcome:"early_refund",actor,parsed:d}),latest=plan.details;
      if(current.state!=="refunding"||latest.earlyCancellation?.returns[actor]?.observed||!latest.released||financialPSBT(latest.released.signedArkTx).id!==id||recoveryDigest({locks:latest.locks,consent:latest.releaseConsent})!==recoveryDigest({locks:original.locks,consent:original.earlyCancellation?.returns[actor]?.consent}))throw new Error("Financial early return authority changed.");
      verifyReleaseConsent(plan,latest.released,latest);return plan;
    }
    const sameRefund=original.outcome!=="refund"||recoveryDigest({cancellation:d.cancellation,consent:d.refundConsent})===
      recoveryDigest({cancellation:original.cancellation,consent:original.refundConsent});
    const sameRuling=original.outcome!=="dispute"||sameSignedRuling(d,original)&&d.executor===original.executor&&
      recoveryDigest({allocation:d.allocation,selection:d.rulingSelection})===recoveryDigest({allocation:original.allocation,selection:original.rulingSelection});
    if(d.outcome!==original.outcome||
      recoveryDigest({locks:d.locks})!==recoveryDigest({locks:original.locks})||
      !sameRefund||!sameRuling||
      !d.released||financialPSBT(d.released.signedArkTx).id!==id)
      throw new Error("Financial payout authority changed. Retain the exact operation and reconcile its outcome.");
    if(original.outcome==="refund"&&(current.state!=="refunding"||d.outcome!=="refund"||!d.released||financialPSBT(d.released.signedArkTx).id!==id))
      throw new Error("Financial cooperative refund no longer authorizes this exact operation.");
    if(original.outcome==="withdrawal"){
      verifyTerms(current);
      if(current.state!=="withdrawing"||d.outcome!=="withdrawal"||!d.released||financialPSBT(d.released.signedArkTx).id!==id)
        throw new Error("Financial withdrawal no longer authorizes this exact refund.");
      return settlementPlan(current,{parsed:d});
    }
    if(original.outcome==="dispute"){
      if(current.state!=="adjudicating"||!d.released||financialPSBT(d.released.signedArkTx).id!==id||!rulingConsent(current,tradeActor(keys,snapshot.id),d)||rulingUsesBitcoin(current,d))
        throw new Error("Financial ruling no longer authorizes this exact settlement.");
      verifyRuling(current,d.released,d);
    }
    return settlementPlan(current,{parsed:d});
  }

  async function checkRenewal(id:string,generation:string){
    const trade=await call<Trade>("trade",{id});
    if(trade.id!==id||details(trade).generation!==generation)throw new Error(tradeMembershipRequired);
    await memberFor(trade);
    return trade;
  }
  // Only a sibling's verified automatic spend can retire a sale permission.
  // A wallet send, a missing coin or a coordinator retry never suffices.
  const sold=new Map<string,LockedOutput>();
  function rememberSale(trade:Trade,d:TradeDetails){
    if(trade.maker_role!=="seller"||!d.offlinePairing||trade.maker!==tradeActor(keys,trade.id))return;
    let publication:string,point:string,paired:LockedOutput|undefined;
    if(d.jointReturn){
      // A late joint sale still spent publication:1. verifyTerms checked
      // the signed renewal against both original outputs at the taken rate.
      publication=d.locks[0].txid;
      point=publication+":1";
      if(sold.has(point))return;
      const {operation,jointRenewal}=JSON.parse(d.jointReturn.take.command.payload);
      paired=JSON.parse(jointRenewal.command.payload).locks[0];
      if(!paired||paired.txid!==operation)return;
    }else{
      if(!d.makerBondPaired||!d.offlinePairing.operation||!d.pairingConsent)return;
      const evidence=pairingEvidence(trade,d);
      if(evidence?.kind!=="offline")return;
      const {saleTxid,shared}=evidence.source;
      publication=evidence.publication.txid;
      point=saleTxid?saleTxid+":"+(shared?.vout??0):publication+":1";
      if(sold.has(point))return;
      paired=pairingLocks(trade,d).find(l=>l.role==="maker_bond");
      if(!paired||paired.txid!==evidence.operation)return;
    }
    sold.set(point,paired);
    sales.afterSale(journal.operations.values(),publication);
  }
  function observeSaleFill(trade:Trade,d=details(trade)){
    // A stale or incomplete display cache is never authority to spend, and
    // must not prevent other offers from being restored.
    try{rememberSale(trade,verifyTerms(trade,d));}catch{return;}
  }
  const sales=deferredSales(s.enqueueTradeWork,async(bond,record)=>{
    const {member,offlinePairing,deferSale}=record.funding!;
    const base=member.id+":activate_sale:"+bond;
    if(!sold.size){
      if(!deferSale)return "done";
      const prior=await read<SavedCommand>("commands",base);
      guard();
      if(prior&&prior.status!=="rejected")return "done";
    }
    const {trade,pending,spentBy,spentConsent}=await call<components["schemas"]["SaleApprovalStatus"]>("trade",{id:member.id,sale_bond:bond});
    const d=verifyTerms(trade);
    const approved=makerDeposit(member,bond,record);
    if(trade.state==="draft"&&approved.state(trade,d)==="reserved")
      throw new FinancialPending("Waiting for the sale to be listed.");
    if(pending!==true||d.generation!==member.generation||!["listed","paused"].includes(trade.state)||!d.publicUntil||d.publicUntil*1000<=Date.now()||
      d.offlinePairing?.limitSats!==offlinePairing!.limitSats||d.offlinePairing.operation||
      approved.state(trade,d)!=="published"||!sameEscrowLocks(d.locks,approved.payload.locks))return "done";
    // A restored device may have no local activation receipts. Verify the
    // maker's original permission and the winning fill independently.
    let previous:LockedOutput|undefined;
    if(spentBy){
      if(!spentConsent||!verifiedTraderCommandBytes(member.id,spentConsent)||
         spentConsent.command.actor!==member.actor||spentConsent.command.action!=="pair_bond")return "done";
      const source=JSON.parse(spentConsent.command.payload);
      if(source.generation!==member.generation||source.limitSats!==offlinePairing!.limitSats||
         !sameEscrowLocks(source.locks,approved.payload.locks))return "done";
      const point=source.saleTxid?source.saleTxid+":"+(source.shared?.vout??0):bond+":1";
      previous=sold.get(point);
      if(!previous||previous.txid!==spentBy)return "done";
    }else if(!deferSale||spentConsent)return "done";
    const slot=spentBy?base+":"+spentBy:base;
    if(sold.size){
      const prior=await read<SavedCommand>("commands",slot);
      guard();
      if(prior&&prior.status!=="rejected")return "done";
    }
    await memberFor(trade);
    requireIdle(trade);
    if(!await authority(trade))throw new FinancialBusy("Waiting for this offer’s active wallet.");
    guard();
    if(previous){
      const {txid,vout,script,value}=previous;
      const {vtxos,page}=await wallet.indexerProvider.getVtxos({outpoints:[{txid,vout}]});
      const coin=vtxos[0];
      if(page&&page.current<page.total||vtxos.length!==1||coin.txid!==txid||coin.vout!==vout||
         coin.value!==value||coin.script!==script||coin.assets?.length)
        throw new FinancialPending("Waiting for the previous sale to be confirmed.");
      guard();
    }
    const txid=await connection.prepareSale(record,async(signedArkTx,shared)=>{
      const {approveOfflinePairing}=await import("./offline-pairing-approval");
      const offlineGrant=await approveOfflinePairing(wallet,keys,record,approved.payload.locks,{signedArkTx,shared,spentBy});
      guard();
      const payload={generation:member.generation,locks:approved.payload.locks,offlineGrant,...(spentBy&&{spentBy})};
      const packed=tradeCommandPayload(payload);
      let created=false;
      const saved=await saveCommand(trade,"activate_sale",payload,packed,slot,{onCreated:()=>{created=true;}});
      if(!created)throw new TradeValidationError("This deposit already has a sale approval.");
      try{await sendReceipt(saved,true);}
      catch(error){
        // Only the SDK invocation that still holds these exact inputs
        // can continue after a lost acknowledgement.
        const pending=await read<SavedCommand>("commands",slot);
        if(pending?.status!=="pending"||!pending.transport||!await lookupReceipt(pending))throw error;
      }
      guard();
    },previous?sold:undefined);
    if(!txid)return "wait";
    await s.refresh();
    return "done";
  });
  // A committed approval already authorizes the coordinator to finish the
  // exact transaction. Keep observation evidence, never a second dispatch.
  async function recordPairing(trade:Trade,d:TradeDetails){
    // The preapproved spend belongs to the coordinator's journal. Its
    // receipt was verified in verifyTradeConsent. Never dispatch it locally.
    if(d.offlinePairing?.operation)return;
    const member=members.get(trade.id);
    if(!member||member.actor!==trade.maker||member.generation!==d.generation||!d.released)
      throw new TradeValidationError("The signed deposit pairing is missing.");
    const plan=settlementPlan(trade,{outcome:"pairing",parsed:d});
    const id=financialPSBT(d.released.signedArkTx).id;
    if(journal.operations.has(id))return;
    verifyReleaseConsent(plan,d.released);
    if(trade.maker_role==="buyer"){
      validatePayoutBundle(plan,d.released,payoutTemplate(wallet,plan),[d.maker.key,d.arbiter]);
      buyerPreview=previewPayout(trade,d,member,id);
    }
    await connection.recordPairing(member,plan,d.released);
    guard();
  }
  // Called only after memberFor verified the maker proof and its exact output.
  async function recoverPairing(trade:Trade,member:TradeMember,d:TradeDetails){
    const pending=pendingMakerPairing(journal,trade,member.actor,d);
    if(!pending)return;
    await journal.recoverPairing(pending.id,member,pending.consent,wallet.indexerProvider,walletNetwork.signer.slice(2),guard,d.pairingSignatures);
    guard();
  }
  async function followTrade(trade:Trade){
    const role=roleOf(trade,tradeActor(keys,trade.id));
    if(!role)throw new Error(tradeMembershipRequired);
    const follow=followUpFor(trade,role);
    if(follow.action)return action({trade,action:follow.action});
    // A verified update can reach the worker before an in-flight command's
    // reply. Recover receipts after the trade advances without sending a
    // matched-state command against a later state.
    let {member,terms}=await memberFor(trade);
    for await(const saved of pendingCommands<SavedCommand>({trade:trade.id,actor:member.actor})){
      const next=await reconcilePending(saved,trade,"passive");
      if(next&&BigInt(next.revision)>BigInt(trade.revision)){
        terms=verifyTerms(next);
        if(next.id!==trade.id||terms.generation!==member.generation)
          throw new Error("Financial receipt belongs to a different trade or generation.");
        trade=next;
      }
    }
    await recoverPairing(trade,member,terms);
    const note=s.instructions?.get(trade.id);
    if(note&&trade.state!=="matched"&&trade.state!=="listed"){
      const verified=verifyTerms(trade);
      if(role==="seller"&&instructionsReady(note,trade,verified)){
        await admit(trade);
        // Observation can span a new trade revision or the chat deadline.
        const latest=s.pendingTrade?.(trade.id);
        if(latest&&BigInt(latest.revision)>BigInt(trade.revision))return trade;
        if(instructionsReady(note,trade,verified)){
          await queueChat(trade,member.actor,note.text,note.approval);
          return trade;
        }
      }
      await s.instructions!.clear(note);
    }
    return trade;
  }

  async function sync(trade:Trade,member:TradeMember,terms=verifyTerms(trade),securePrincipal=false,remaining?:string[],choice?:InstructionChoice){
    // Keep the verified snapshot and its decoded terms together across retries.
    function advance(next:Trade,expectedGeneration?:string){
      if(BigInt(next.revision)<=BigInt(trade.revision))return;
      const verified=verifyTerms(next);
      if(next.id!==trade.id||expectedGeneration!==undefined&&verified.generation!==expectedGeneration)
        throw new Error("Financial receipt belongs to a different trade or generation.");
      terms=verified;
      trade=next;
    }
    if(trade.maker_role==="seller"&&member.actor===trade.maker&&trade.state==="matched"&&!terms.makerBondPaired&&journal.reservations?.inputs.length){
      const restored=await restoreReservedCommands("pair_bond",member);
      remaining?.push(...restored);
    }
    // Resolve interrupted command receipts through the same durable owner.
    // A market hint may already show the accepted return, but it does not
    // acknowledge the local command. Never replace its bytes on reload.
    for await(const saved of remaining?stillPending(remaining):pendingCommands<SavedCommand>({trade:trade.id,actor:member.actor})){
      const action=saved.signed.command.action;
      if(action==="match"){
        const take=savedTake(saved);
        if(take)advance(await finishTake(take,trade));
        continue;
      }
      const next=await reconcilePending(saved,trade,"sync");
      // Only a renewed draft may introduce a new generation.
      if(next)advance(next,action==="draft"?undefined:member.generation);
      if(action==="pair_bond"&&next)await recoverPairing(trade,member,terms);
    }
    // memberFor already captured this trade for the worker's coalesced
    // recipient recovery. Its reads/saves never join this financial command.
    if(["completed","withdrawn","refunded","resolved"].includes(trade.state)){void s.refresh().catch(()=>{});return trade;}
    if(terms.rollover||trade.state==="withdrawing"&&terms.expiryReturn)return trade;
    if(trade.state==="withdrawing"&&member.actor===trade.maker&&!terms.released){
      await grant(trade.id);
      const updated=await call<Trade>("trade",{id:trade.id,withdrawal_progress:true});
      verifyTerms(updated);
      if(updated.state==="withdrawn")void s.refresh().catch(()=>{});
      return updated;
    }
    // An immutable Bitcoin authorization cannot resume the competing Ark
    // payout. Its own recovery/command owner observes the exact Bitcoin bytes.
    if(terms.bitcoin||
      trade.state==="adjudicating"&&currentEscrowRenewal(terms))return trade;
    // A contribution can be observed in Ark before its market notification
    // succeeds (including a concurrent peer update). Resume its saved bytes and
    // register the same exact outputs against the current market revision.
    if(terms.outcome!=="pairing"&&terms.outcome!=="early_refund"){
      const funded=await settleFunding(trade,member,terms);if(funded.revision!==trade.revision)return funded;
    }
    if(trade.state==="draft"||trade.state==="listed"||trade.state==="paused")return trade;
    // Release already has saved, verified input coverage on both devices.
    // A restored session must not regenerate exchange ciphertext or reopen
    // the closed funding phase before resuming its exact finalization.
    let canonical=trade;
    let activePlan=settlementPlan(trade,{parsed:terms});
    if(activePlan.outcome==="early_refund"){
      const leg=activePlan.details.earlyCancellation?.returns[member.actor];
      if(!leg||leg.observed||leg.automatic)return trade;
      if(leg.batch){
        await grant(trade.id);
        const updated=await call<Trade>("trade",{id:trade.id,withdrawal_progress:true});
        if(verifyTerms(updated).earlyCancellation?.returns[member.actor]?.observed)void s.refresh().catch(()=>{});
        return updated;
      }
      activePlan=settlementPlan(trade,{outcome:"early_refund",actor:member.actor,parsed:activePlan.details});
      trade=activePlan.snapshot();
    }
    let d=activePlan.details;
    const role=roleOf(activePlan,member.actor);
    const pairing=pairingStep(trade,d);
    const cap=d.directFunding?.autoPairSellerMaxSats;
    // A spent offline grant never authorizes signing with replacement coins.
    const automaticSale=!securePrincipal&&!d.offlinePairing&&role==="seller"&&!!cap&&!saleReserveIssue(BigInt(cap),BigInt(trade.principal_sats));
    if(pairing==="pair"&&
      ((securePrincipal||automaticSale||d.directFunding?.autoPairBuyer&&role==="buyer")&&!!d.fundingDeadline&&Date.now()<d.fundingDeadline*1000)&&member.actor===trade.maker&&d.locks.some(lock=>lock.role==="taker_bond")&&Object.keys(d.funding??{}).length===0){
      if(automaticSale)verifyTerms(trade);
      requireIdle(activePlan);
      emitProgress("secure",trade,{funding:true});
      if(trade.maker_role==="buyer")await checkEscrow(trade);
      const plan=settlementPlan(trade,{outcome:"pairing",parsed:d});
      const source={generation:d.generation,locks:plan.locks};
      if(trade.maker_role==="seller"){
        s.beforeFunding();
        const maker=escrowSigner(keys,member);
        let payout:Payout,operation:string;
        try{
          ({payout,operation}=await connection.pairSale(member,plan,maker.signer,{automaticSale,authorize:batch=>checkEscrow(trade,batch)}));
        }finally{maker.raw.fill(0);}
        guard();
        const securePrincipal=trade.principal_sats;
        const consent:TradeCommand={command_id:crypto.randomUUID(),actor:member.actor,trade_id:trade.id,expected_revision:trade.revision,
          action:"pair_bond",payload:JSON.stringify({...source,operation,securePrincipal}),network:NETWORK,coordinator:COORDINATOR};
        const pairingConsent={command:consent,signature:signTrade(tradeCommandBytes(consent),keys,trade.id)};
        if(choice)await s.instructions!.stage(trade,consent.command_id,choice);
        return post(trade,"pair_bond",{...source,payout,securePrincipal,pairingConsent});
      }
      return post(trade,"pair_bond",{...source,payout:await signPayout(wallet,keys,member,plan)});
    }
    if(d.outcome==="pairing"){
      if(member.actor===trade.maker)await recordPairing(trade,d);
      return trade;
    }
    if((trade.state==="releasing"||trade.state==="withdrawing"||trade.state==="refunding"||trade.state==="adjudicating")&&d.released){
      const released=d.released;
      const withdrawal=trade.state==="withdrawing"&&d.outcome==="withdrawal";
      if(withdrawal?member.actor===trade.maker:role===payoutExecutor(activePlan,d)){
        if(d.outcome==="dispute"&&!rulingConsent(activePlan,member.actor,d))return trade;
        const id=financialPSBT(released.signedArkTx).id;
        if(!await authority(trade,id))throw new TradeValidationError("Continue this trade's exact payout on its active device.");
        // Reservation-only startup omits observed operations. The saved exact
        // payout still owns market completion, even while display history waits.
        const retained=journal.operations.has(id)||!!await journal.saved(id,"submit");guard();
        const intent=payoutIntent(d);
        emitProgress(intent,canonical);
        const result:PayoutResult={};
        const approval=!retained&&approvedPayout?.id===trade.id&&approvedPayout.revision===trade.revision&&approvedPayout.state===trade.state
          ?approvedPayout:undefined;
        if(approval)approvedPayout=undefined;
        const execution={payout:(operation:string,snapshot:Trade,submitEvent?:string)=>authorizePayout(operation,snapshot,approval,result,submitEvent)};
        if(retained)await connection.resume(id,execution);else{
          requireIdle(d.outcome==="early_refund"?canonical:d.outcome==="refund"||d.outcome==="dispute"?activePlan:undefined);
          const savedTimeoutReturn=d.earlyCancellation?.makerTimeout&&d.earlyCancellation.consent.command.actor===member.actor;
          const releaseInputs=approval&&role==="seller"?prefetchReleaseInputs(wallet,activePlan,id):undefined;
          const payout=savedTimeoutReturn?released:await signPayout(wallet,keys,member,activePlan,released);
          await connection.tradePayout(member,activePlan,payout,undefined,{...execution,releaseInputs});
        }
        if(result.prepared&&BigInt(result.prepared.revision)>BigInt(canonical.revision)){
          trade=canonical=result.prepared;
        }
        if(journal.operations.get(id)?.status==="observed"){
          // Balance display and fence cleanup can proceed independently.
          void s.refresh().catch(()=>{});
          if(result.prepared===canonical)emitProgress(intent,canonical);
          const completed=await (result.complete?.()??completeArk(canonical,id));
          guard();if(!result.complete)verifyTerms(completed);s.capture(completed,member);
          emitProgress(intent,completed,{pending:false});
          return completed;
        }
      }
    }
    if(pairing==="approve"&&role==="buyer"){
      const expired=()=>offlineBuyerPaired(trade,d)&&disputeWindowOpen(d,Date.now());
      if(expired())return trade;
      return measured(keys.accountID,trade.id,"buyer authorization",async()=>{
      const preview=buyerPreview?.id===trade.id?buyerPreview:undefined;
      if(preview)buyerPreview=undefined;
      const preSigned=preview&&preview.scope===payoutScope(trade,d)?preview.payout:undefined;
      const {payout,expiry}=await prepareBuyerApproval(wallet,keys,member,activePlan,journal,{
        preSigned,current:guard,destination:()=>onchainAddress(wallet.identity),
        observe:async()=>{
          const expiry=escrowExpiry(await observedLocks(activePlan));
          guard();
          emitProgress("secure",trade);
          return expiry;
        },
      });
      guard();
      // A new renewal proof changes the signed command even for the same
      // payout. Recover its receipt or repeat its exact bytes after a timeout.
      let funded=await resumeBatchApproval(trade,"payout",payout);
      if(!funded){
        const refresh=await signBatch(member,activePlan,undefined,expiry);
        guard();
        if(expired())return trade;
        funded=await post(trade,"payout",{payout,locks:d.locks,generation:d.generation,refresh});
      }
      emitProgress("secure",funded,{stage:"Payout approved",pending:false});
      return funded;
      });
    }return canonical;
  }
  async function start(terms:OfferTerms){
    const {role,principal,minimum,fiat,minimumFiat,currency,paymentOptions,publicDuration,appearance,rate,premiumBps=0,swift,reserve,fundingWindow,contractDescription=""}=terms;
    const paymentMethods=paymentOptions.map(o=>o.method);
    const limits=walletNetwork.offerPolicy?.offerLimits;
    if(!limits)throw new TradeValidationError("Refresh the market settings before creating an offer.");
    const issue=listingPolicyIssue(limits,currency,paymentMethods,premiumBps,publicDuration);
    if(issue||BigInt(fiat)>BigInt(limits.maxFiatMinor))throw new TradeValidationError(issue??"The amount exceeds the current limit.");
    if(!validEconomics(terms.economics)||!sameSignedFields(terms.economics,walletNetwork.offerPolicy?.economics))
      throw new TradeValidationError("The limits, fees or penalties changed. Review the offer again.");
    if(!validContractDescription(contractDescription))throw new TradeValidationError("Enter a contract description of up to 1,000 characters.");
    verifyRate(rate,walletNetwork.arbiter,true);
    const fundingPolicy=makerFundingPolicy(paymentMethods,walletNetwork.offerPolicy);
    if(!fundingWindow||!fundingPolicy?.choices.includes(fundingWindow))throw new TradeValidationError("Choose a supported maker funding window.");
    if(!walletNetwork.arbiter)throw new TradeValidationError("The marketplace platform is unavailable.");
    if(!s.reservationsKnown())throw new Error("Financial restore this account's saved reservations before starting a trade.");
    if(!/^[0-9a-f]{64}$/.test(appearance))throw new TradeValidationError("Choose a valid fresh trade persona.");
    const candidate=reviewMember(),review=reviewing,member=await candidate,{id,generation}=member;
    const channel=await s.access();guard();
    const discard=channel.prepareGrant(member.actor)??review?.discardChallenge;
    emitProgress("offer",id);
    const draft={id,revision:"0"} as Trade;
    try{
      const identity=await prepareParticipant(member,appearance,review?.profile);
      const result=await post(draft,"draft",{economics:terms.economics,makerRole:role,principal,minimum,fiat,minimumFiat,currency,paymentOptions,latestMatchAt:Math.floor(Date.now()/1000)+limits.draftLifetime+publicDuration,publicDuration,rate,premiumBps,policy:POLICY,generation,swift,reserve,
        directFunding:{fundingWindow,...(role==="buyer"&&{autoPairBuyer:true}),
          ...((role==="buyer"||minimum===principal&&minimumFiat===fiat)&&{readyOnJoint:true})},contractDescription:contractDescription||undefined,person:identity});
      if(reviewing===review)reviewing=undefined;return result;
    }finally{discard?.();emitProgress("offer",id,{pending:false});}
  }
  function takeExecution(onSaved?:Parameters<typeof prepareTakeContribution>[2],choice?:InstructionChoice){
    // Only the match receipt can promote the proposed taker to a participant.
    // Keep the selected quote in the room and report progress without a snapshot.
    return {funding:(id:string,record:SubmitRecord,jointInputs?:Parameters<typeof escrowExpiry>[0])=>
      prepareTakeContribution(id,record,onSaved,choice,jointInputs&&escrowExpiry(jointInputs))};
  }
  // Include the sale in the existing bond lookup. Only an eligible sibling
  // output can participate. A missing or spent sale leaves the ordinary take.
  async function takeInputs(trade:Trade,prospect:Trade){
    const d=details(trade),limit=d.offlinePairing?.limitSats;
    if(trade.maker_role!=="seller"||!d.salePermit||!d.offlinePairing?.joint||!limit||
      BigInt(prospect.principal_sats)>BigInt(limit)||d.locks.length!==1)return observedLocks(trade);
    const source={txid:d.locks[0].txid,vout:1,value:Number(spendableSaleSats(limit)),
      script:hex(pairingTree(d.maker.payoutKey,d.arbiter,d.operator,d.delay,true,true).pkScript)};
    const batch=observeSale(wallet,trade,source);
    const coins=await observedLocks(trade,false,batch);
    const {vtxos}=(await batch).sale,coin=vtxos[0];
    if(vtxos.length===1&&coin.script===source.script&&coin.value===source.value&&!coin.assets?.length&&
      canSpendOffchain(coin,{timestamp:new Date()})&&!renewalDue([coin]))coins.push(coin);
    return coins;
  }
  async function fundTake(trade:Trade,prospect:Trade,member:TradeMember,choice?:InstructionChoice,split=false):Promise<Trade>{
    emitProgress("match",trade,{funding:true});
    let attempt:SavedTake|undefined,created=false;
    try{
      const execution=takeExecution((take,fresh)=>{attempt=take;created=fresh;},choice);
      // Admission checks run alongside the fresh coin read. The persona proof
      // travels with the resulting preparation, before any funds can move.
      let coins:Awaited<ReturnType<typeof observedLocks>>|undefined;
      const id=await connection.fundTrade(member,prospect,async()=>{
        coins=await (split?observedLocks(trade):takeInputs(trade,prospect));guard();
        return admitStanding(trade.id);
      },{...execution,authorize:async()=>{checkReservations();return coins;},renewing:renewalProgress("match",trade.id),
        async finalizing(){
          emitProgress("match",trade.id,{funding:true,milestone:"submitted",stage:"Confirming your lock…"});
        },
      });
      if(!attempt||attempt.operation!==id)
        throw new TradeValidationError("The exact take is saved. Continue it to verify the winning match.");
      return await finishTake(attempt,trade,created);
    }catch(error){
      if(error instanceof FundingAdmissionRefused){
        if(attempt)await retireRefusedTake(attempt.saved);
        if(error.retired&&(error.cause as {code?:string}).code==="take_admission")
          throw new WalletRefusal("The offer couldn’t be accepted. No funds were sent. Try again shortly.");
        throw error;
      }
      if(!attempt)throw error;
      // Never replace an attempted joint spend based on a transport error.
      // A stale sale needs a terminal refusal for this exact signed take.
      if(!split&&trade.maker_role==="seller"&&error instanceof ServiceError&&error.status===409&&error.code==="joint_sale_unavailable"&&
        JSON.parse(attempt.saved.signed.command.payload).take?.joint){
        const {operation,saved}=attempt;
        const decision=await takeStatus(saved).catch(()=>undefined);
        if(decision?.state==="refused"){
          const phase=await journal.phase(operation,"submit");guard();
          if(phase.record&&phase.value?.stage==="submit"&&phase.value.funding?.joint){
            await journal.refuseJoint(operation,phase.value,phase.record,guard);
            if(await retireRefusedContribution(saved))return fundTake(trade,prospect,member,choice,true);
          }
        }
      }
      // A writer failure after an accepted receipt cannot turn a completed
      // Take back into a pending one. The retry queue only owns pending rows.
      const current=await read<SavedCommand>("commands",attempt.saved.id);
      guard();
      if(current?.status==="done"&&current.receipt&&current.signed.signature===attempt.saved.signed.signature){
        verifyMatchReceipt(attempt.saved,current.receipt);
        throw new FinancialPending("Offer accepted. Reopen the trade to check your wallet connection.",{cause:error});
      }
      queueSavedTake(attempt.saved.id);
      checkingTake(attempt.saved,error);
      throw new FinancialPending("Checking your saved contribution in the background.",{cause:error});
    }
  }
  async function acceptOffer({trade,appearance,fiat,rate,paymentMethod:method,acceptedDescription,paymentInstructions}:TradeActionRequest):Promise<Trade>{
    emitProgress("match",trade.id,{revision:trade.revision});
    const d=details(trade);
    if(!d.directFunding)throw new FinancialPending("This offer lacks signed funding terms. Its original records are retained.");
    const actor=tradeActor(keys,trade.id);
    const {take}=await pendingTakeFor(trade.id,actor,"match");
    if(take){
      emitProgress("match",trade.id,{funding:true,revision:trade.revision});
      return finishTake(take,trade);
    }
    if(d.operator!==walletNetwork.signer.slice(2))throw new TradeValidationError("Ark changed its signing key. Choose a new offer.");
    if(!appearance||!/^[0-9a-f]{64}$/.test(appearance))throw new TradeValidationError("Choose a valid fresh trade persona.");
    if(!rate)throw new TradeValidationError("Review the current exchange rate before accepting.");
    verifyRate(rate,d.arbiter,true);
    if(!method||!d.paymentOptions.some(o=>o.method===method))throw new TradeValidationError("Choose one of this offer’s payment methods.");
    if(d.contractDescription&&acceptedDescription!==d.makerConsent.signature)
      throw new TradeValidationError("Read and accept the maker’s instructions before locking funds.");
    verifyTerms(trade);
    const channel=await s.access();guard();
    const discard=channel.prepareGrant(actor)??reviewing?.discardChallenge;
    try{
      await fees.confirm(trade,d,()=>call<Trade>("listing",{id:trade.id}));guard();
      const selected=selectTradeAmount(trade,fiat??trade.fiat_minor,rate,d);
      const candidate=reviewMember(trade),review=reviewing;
      const member=await candidate;
      const takerPerson=await prepareParticipant(member,appearance,review?.profile);
      const prospect={...selected,taker:member.actor,details:JSON.stringify({...details(selected),taker:takerPerson,paymentMethod:method})};
      if(reviewing===review)reviewing=undefined;
      accepting.add(trade.id);
      try{return await fundTake(trade,prospect,member,paymentInstructions);}
      finally{accepting.delete(trade.id);wakeTakeRecovery();}
    }finally{discard?.();}
  }
  async function openDispute(trade:Trade,member:TradeMember):Promise<Trade>{
    trade=await call<Trade>("trade",{id:trade.id});verifyTerms(trade);
    if(!disputeWindowOpen(details(trade),Date.now()))throw new Error("A dispute can open after the maker funding window ends.");
    trade=await settleFunding(trade,member);requireIdle(trade);
    const d=details(trade);
    if(d.locks.length!==2||Object.keys(d.funding??{}).length)throw new Error("Financial dispute must reconcile the exact pending deposit first.");
    const locks=await observedLocks(trade,true);
    const refresh=await signBatch(member,trade,undefined,escrowExpiry(locks));
    const opened=await post(trade,"dispute",{generation:d.generation,previousState:trade.state,locks:d.locks,refresh});
    if(!rotationTarget(d)&&!renewalDue(locks))return opened;
    // The dispute receipt remains sufficient even if the optional progress read fails.
    try{return await checkSponsoredRenewalProgress(opened);}catch{guard();return opened;}
  }
  async function earlyReturn(trade:Trade,member:TradeMember,action:"cancel_early"|"return_cancelled",fundingClosure:boolean):Promise<Trade>{
    // The reviewed revision and exact locks reach the locked coordinator
    // transition unchanged. Another detail read cannot strengthen that CAS.
    requireIdle(trade);
    const d=details(trade);
    const closure=fundingClosure?fundingClosurePlan(trade,member.actor,Date.now(),d):undefined;
    const early=d.earlyCancellation,leg=early?.returns[member.actor];
    if(action==="cancel_early"?(fundingClosure?!closure:!canCancelEarly(trade,member.actor,d)):
      d.outcome!=="early_refund"||!early||!leg?.swept&&(early.consent.command.actor===member.actor||!!leg))
      throw new Error("Early cancellation or return is unavailable for this trade.");
    if(!await authority(trade))throw new Error("Continue this trade on its active device.");
    const plan=closure??settlementPlan(trade,{outcome:"early_refund",actor:member.actor,parsed:d});
    const canBatch=action==="return_cancelled"||!!closure;
    if(canBatch){
      const retained=await resumeBatchApproval(trade,action);
      if(retained)return sync(retained,member);
    }
    const coins=await observedLocks(plan,canBatch);
    if(canBatch&&coins.some(coin=>canRecoverOnchain(coin,{timestamp:new Date()}))){
      const refresh=await signBatch(member,plan);
      const accepted=await post(trade,action,{generation:d.generation,previousState:trade.state,locks:d.locks,refresh,...(closure?{makerTimeout:true}:{})});
      return sync(accepted,member);
    }
    if(leg?.swept)throw new WalletRefusal("The deposit is not available for a batch return yet. Check again shortly.");
    if(closure){
      const payout=JSON.parse(d.takerConsent!.command.payload).payout as Payout;
      validatePayoutBundle(plan,payout,payoutTemplate(wallet,plan),[d.taker!.key]);
      return post(trade,"cancel_early",{makerTimeout:true,generation:d.generation,previousState:trade.state,locks:d.locks,payout});
    }
    const template=payoutTemplate(wallet,plan);
    return post(trade,action,{generation:d.generation,previousState:trade.state,locks:d.locks,
      payout:{signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)}});
  }
  async function cooperativeRefund(reviewed:Trade,member:TradeMember,action:"cancel"|"refund"):Promise<Trade>{
    const fresh=await call<Trade>("trade",{id:reviewed.id}),d=verifyTerms(fresh);
    const changed=()=>new Error("Financial trade changed. Review the latest cancellation terms before continuing.");
    if(fresh.id!==reviewed.id||d.generation!==member.generation||fresh.revision!==reviewed.revision)
      throw changed();
    const trade=await settleFunding(fresh,member,d);
    if(trade.revision!==fresh.revision)throw changed();
    requireIdle(trade);
    if(Object.keys(d.funding??{}).length)throw new Error("Financial trade must reconcile every reserved deposit before constructing its refund.");
    await checkEscrow(trade);
    if(action==="refund"){
      const proposed=JSON.parse(d.cancellation?.command.payload??"{}").payout;
      if(trade.state!=="cancelling"||!proposed||d.cancellation?.command.actor===member.actor)
        throw new Error("Financial refund needs the other participant's explicit agreement.");
      const plan=settlementPlan(trade,{outcome:"refund",parsed:d});
      verifyRefundConsent(plan,proposed,false,plan.details);
      validatePayoutBundle(plan,proposed,payoutTemplate(wallet,plan),[]);
      const payout=roleOf(plan,member.actor)==="buyer"?await signPayout(wallet,keys,member,plan):proposed;
      return post(trade,"refund",{payout});
    }
    if(!["matched","funded","payment_sent"].includes(trade.state))throw new Error("Financial cancellation is unavailable after release begins.");
    const plan=settlementPlan(trade,{outcome:"refund",parsed:d}),template=payoutTemplate(wallet,plan);
    const payout=roleOf(plan,member.actor)==="buyer"?await signPayout(wallet,keys,member,plan):{signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)};
    return post(trade,"cancel",{previousState:trade.state,payout});
  }
  async function withdrawListing(trade:Trade,member:TradeMember):Promise<Trade>{
    requireIdle();
    if(!["listed","paused"].includes(trade.state)||member.actor!==trade.maker||!await authority(trade))
      throw new Error("Financial withdrawal needs this unmatched listing's maker and current writer.");
    const retained=await resumeBatchApproval(trade,"withdraw");
    if(retained)return sync(retained,member);
    const [bond]=await observedLocks(trade,true);
    const plan=settlementPlan(trade,{outcome:"withdrawal"});
    if(bond&&canRecoverOnchain(bond,{timestamp:new Date()})){
      const refresh=await signBatch(member,plan);
      const accepted=await post(trade,"withdraw",{generation:plan.details.generation,locks:plan.details.locks,refresh});
      return sync(accepted,member);
    }
    const template=payoutTemplate(wallet,plan);
    // Reserve against matching BEFORE adding maker Bitcoin signatures. The
    // accepted command preserves exact consent; both effect barriers follow.
    return post(trade,"withdraw",{payout:{signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)}});
  }
  async function releasePayment(trade:Trade,member:TradeMember):Promise<Trade>{
    const d=details(trade);
    if(trade.state!=="payment_sent"||roleOf(trade,member.actor)!=="seller"||!d.payout&&!d.readinessProof)
      throw new Error("Financial trade needs the buyer's exact payout authorization.");
    return measured(keys.accountID,trade.id,"seller release consent",async()=>{
      if(d.payout){
        const approval=releaseApproval(d.payout);
        // A grant proves membership. The status lookup can only suggest an
        // idle fence. Neither operation authorizes a payment or moves a lease.
        const ordinary=d.makerBondPaired&&!d.renewalHistory?.length&&!d.dispute&&!d.readinessProof;
        const handoff=ordinary&&s.reservationsKnown()?writerFor(trade).prepareRelease(approval.operation):undefined;
        let approved=false;
        try{
          if(ordinary)await Promise.all([admit(trade,"release"),grant(trade.id)]);
          else await admit(trade,"release");
          guard();
          const accepted=await post(trade,"release",approval);
          if(handoff&&accepted===approvedPayout&&accepted.state==="releasing"){
            const next=details(accepted);
            approved=next.generation===d.generation&&!!next.released&&financialPSBT(next.released.signedArkTx).id===approval.operation;
          }
          return accepted;
        }finally{handoff?.(approved);}
      }
      await admit(trade,"release");
      const renewedRelease=verifyRenewedRelease(trade,d);
      const plan=settlementPlan(trade,{parsed:{...d,renewedRelease:true}});
      const template=payoutTemplate(wallet,plan);
      // Keep the seller's spending signatures inside the existing submit barrier.
      return post(trade,"release",{renewedRelease,payout:{signedArkTx:psbtString(template.arkTx),
        checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)}});
    });
  }
  async function ensureRenewal(trade:Trade,member:TradeMember,syncOnly:boolean):Promise<Trade>{
    trade=await call<Trade>("trade",{id:trade.id});
    const d=verifyTerms(trade);
    if(trade.id!==member.id||d.generation!==member.generation)throw new Error(tradeMembershipRequired);
    const {automatic,quiet}=escrowRenewalPolicy(trade,d,member.actor);
    if(syncOnly&&!automatic)return trade;
    const retained=await resumeBatchApproval(trade,"renew_escrow");
    if(retained){verifyTerms(retained);return retained;}
    // A selected payout needs explicit review in sponsoredRenewal, even at zero fee.
    if(!automatic)return trade;
    if(quiet)originalDisputeLocks(trade,d);
    const expiry=escrowExpiry(await observedLocks(trade,true));
    const refresh=await signBatch(member,trade,undefined,expiry);
    try{
      return await post(trade,"renew_escrow",{generation:d.generation,dispute:d.dispute?.command.command_id,locks:d.locks,refresh});
    }catch(error){
      if(!commandConflict(error,"revision_changed"))throw error;
      const latest=await call<Trade>("trade",{id:trade.id});verifyTerms(latest);
      if(needsEscrowRenewal(latest))throw error;
      return latest;
    }
  }
  async function action(request:TradeActionRequest):Promise<Trade>{
    let {trade}=request;
    const {action,fundingClosure=false,paymentInstructions}=request;
    if(request.deferSale!==undefined&&(request.deferSale!==true||!request.autoPairLimitSats||trade.maker_role!=="seller")||
       request.autoPairLimitSats!==undefined&&(action!=="publish"||request.autoPairLimitSats!==automaticPairingLimit(trade,details(trade))))
      throw new WalletRefusal(trade.maker_role==="buyer"
        ?"Review automatic pairing for this deposit before publishing.":"Review automatic funding for this fixed sale before publishing.");
    if(paymentInstructions){
      if(!s.instructions||!(action==="lock"||action==="match"&&trade.maker_role==="buyer"))
        throw new WalletRefusal("Only the seller can attach instructions when funding this trade.");
      checkInstructions(paymentInstructions);
    }
    if(action==="match"){
      return acceptOffer(request);
    }
    let remaining:string[]|undefined;
    if(action==="sync"){
      const actor=tradeActor(keys,trade.id);
      const pending=await pendingTakeFor(trade.id,actor,"sync");
      remaining=pending.remaining;
      if(pending.take){
        const accepted=await finishTake(pending.take,trade);
        if(accepted.taker!==actor)return accepted;
        if(BigInt(accepted.revision)>BigInt(trade.revision))trade=accepted;
      }
      // A queued check can outlive a refused or refunded take. Its saved
      // receiving contract does not make this wallet a participant.
      if(!roleOf(trade,actor)){verifyTerms(trade);return trade;}
    }
    const {member,terms}=await memberFor(trade);
    await recoverPairing(trade,member,terms);
    if(action==="renew_offer"){
      const d=terms,rate=request.rate;
      if(d.operator!==walletNetwork.signer.slice(2))throw new WalletRefusal("Ark changed its signing key. Create a new offer.");
      const direct=["listed","paused"].includes(trade.state)&&!d.outcome;
      if(!direct&&(trade.state!=="withdrawn"||d.outcome!=="withdrawal")||trade.maker!==member.actor||trade.taker||d.taker||!d.publicUntil||Date.now()<d.publicUntil*1000||!rate||rate.currency!==trade.fiat_currency)
        throw new WalletRefusal("Renewal needs the returned deposit and a current offer price.");
      verifyRate(rate,d.arbiter,true);
      const limits=walletNetwork.offerPolicy?.offerLimits;
      if(!limits||listingPolicyIssue(limits,trade.fiat_currency,d.paymentOptions.map(o=>o.method),d.premiumBps??0,d.publicDuration)||
        BigInt(trade.maximum_fiat_minor!)>BigInt(limits.maxFiatMinor)||!sameSignedFields(trade.economics,walletNetwork.offerPolicy?.economics))
        throw new WalletRefusal("Trade limits, fees or deposits have changed. Create a new offer to review the current terms.");
      requireIdle(trade);
      if(!direct)await claimStanding(trade);
      if(!await authority(trade))throw new WalletRefusal("Continue this offer on its active device.");
      const replacement={...member,generation:crypto.randomUUID()};
      const {payout:_priorPayout,...previous}=JSON.parse(d.makerConsent.command.payload);
      const payload={...previous,renewFrom:d.generation,generation:replacement.generation,rate,
        minimum:satsForFiat(d.minimumFiat,rate,d.premiumBps),principal:satsForFiat(trade.maximum_fiat_minor!,rate,d.premiumBps),
        latestMatchAt:Math.floor(Date.now()/1000)+limits.draftLifetime+d.publicDuration,person:await person(replacement,d.maker.appearance,d.maker.bitcoinAddress)};
      // A relisting signs a new generation. It cannot spend the old sale reserve.
      if(trade.maker_role==="seller")payload.directFunding={fundingWindow:d.directFunding.fundingWindow};
      if(direct){
        if(depositSats(BigInt(payload.principal),trade.economics)!==BigInt(trade.maker_bond_sats))
          throw new WalletRefusal("The current price changes the deposit. Withdraw it to renew at the new price.");
        const template=rolloverTemplate(wallet,trade,{...d,offlinePairing:undefined,buyerPermit:undefined,salePermit:undefined,
          generation:replacement.generation,maker:payload.person,latestMatchAt:payload.latestMatchAt});
        const {signer,raw}=escrowSigner(keys,member);
        try{
          payload.payout={signedArkTx:psbtString(await signer.sign(template.arkTx)),
            checkpointTxs:await Promise.all(template.checkpoints.map(async cp=>psbtString(await signer.sign(cp)))),
            pendingProof:psbtString(await signer.sign(template.proof))};
        }finally{raw.fill(0);}
      }
      const draft=await post(trade,"draft",payload);
      if(draft.id!==trade.id||draft.state!=="draft"||details(draft).generation!==replacement.generation)throw new WalletRefusal("Renewed offer changed. Check its current terms.");
      const {member:renewed}=await memberFor(draft);
      return direct?draft:publish(draft,renewed);
    }
    const expected=member.actor===trade.maker?terms.maker:terms.taker,
      own=await person(member,expected?.appearance,expected?.bitcoinAddress);
    if(!expected||!sameSignedFields(own,expected))throw new Error("Financial trade changed this wallet's exact keys or payout destination.");
    if(action==="lock"){
      if(trade.state!=="matched"||terms.makerBondPaired||terms.outcome||member.actor!==trade.maker||trade.maker_role!=="seller")
        throw new TradeValidationError("This trade does not need seller funding.");
      if(!terms.fundingDeadline||Date.now()>=terms.fundingDeadline*1000)throw new TradeValidationError("The funding window has ended.");
      return sync(trade,member,terms,true,undefined,paymentInstructions);
    }
    if(action==="publish")return publish(trade,member,request.autoPairLimitSats,request.deferSale);
    if(action==="sync"&&member.actor===trade.taker&&trade.state==="matched"){
      const d=terms;
      if(d.outcome==="pairing"&&d.pairingConsent){
        const {operation}=pairingEvidence(trade,d)!;
        const paired=await completeArk(trade,operation,s.pendingTrade);
        guard();
        verifyTerms(paired);
        s.capture(paired,member);
        return paired;
      }
    }
    if(action==="dispute")return openDispute(trade,member);
    const renewing=action==="renew_escrow"||action==="sync"&&needsEscrowRenewal(trade);
    if(renewing){
      trade=await ensureRenewal(trade,member,action==="sync");
      if(trade.id!==member.id||details(trade).generation!==member.generation)throw new Error(tradeMembershipRequired);
    }
    // A free renewal approval can arrive from either wallet during sync.
    // Use its resulting revision even if the room has no further updates.
    if((renewing||action==="sync")&&(trade.state==="funded"||trade.state==="payment_sent")&&roleOf(trade,member.actor)==="buyer"){
      if(renewing)await memberFor(trade);
      const plan=settlementPlan(trade),d=plan.details;
      if(needsRenewedPayout(trade,d)){
        originalDisputeLocks(trade,d);
        const {payout}=await prepareBuyerApproval(wallet,keys,member,plan,journal,{
          current:guard,destination:()=>onchainAddress(wallet.identity),
          observe:async()=>{await observedLocks(plan);return undefined;},
        });
        guard();
        return post(trade,"replace_payout",{generation:d.generation,locks:d.locks,payout});
      }
    }
    if(renewing)return trade;
    if(action==="accept_ruling")return acceptRuling(trade,member.actor);
    if(action==="paid"){
      await admit(trade,"paid");
      return post(trade,"paid",{renewedRelease:renewedReleaseDigest(trade,terms)});
    }
    if(action==="decline"||action==="retract")return post(trade,action,{});
    if(action==="cancel_early"||action==="return_cancelled")return earlyReturn(trade,member,action,fundingClosure);
    if((action==="release"||action==="cancel"||action==="refund")&&rotationTarget(terms))
      throw new Error("Wait for escrow to finish renewing before approving this payout.");
    if(action==="cancel"||action==="refund")return measured(keys.accountID,trade.id,action==="cancel"?"cancellation request":"refund agreement",()=>cooperativeRefund(trade,member,action));
    if(action==="withdraw"){
      const updated=await withdrawListing(trade,member);
      if(terms.directFunding.autoPairSellerMaxSats&&["withdrawing","withdrawn"].includes(updated.state)){
        verifyTerms(updated);
        await retireSale(journal,terms,guard);
        void s.refresh().catch(()=>{});
      }
      return updated;
    }
    if(action==="release")return releasePayment(trade,member);
    if(action!=="sync")throw new Error("Unknown settlement action.");
    const resume=()=>sync(trade,member,terms,false,remaining);
    return ["releasing","withdrawing","refunding"].includes(trade.state)?measured(keys.accountID,trade.id,trade.state==="refunding"?"refund resumption":"release resumption",resume):resume();
  }
  // This is delivery state for the existing command owner. The store owns
  // authority and bytes; this map joins in-flight work and its retry timer.
  const chatDelivery=new Map<string,{timer?:ReturnType<typeof setTimeout>;attempt:number}>();
  // Order attempts within one conversation without serializing other trades.
  const sendingChat=new Map<string,Promise<void>>();
  function resumeChat(saved:SavedCommand){
    const command=saved.signed.command,id=command.command_id,trade=command.trade_id;
    guard();
    if(command.action!=="chat"||command.actor!==tradeActor(keys,trade)||chatDelivery.has(id))return;
    const finish=()=>{
      chatDelivery.delete(id);
      const note=s.instructions?.get(trade);
      if(note&&saved.id===`${trade}:chat:${note.approval}`)void s.instructions!.clear(note).catch(()=>{});
    };
    const delivery={attempt:0,timer:undefined as ReturnType<typeof setTimeout>|undefined};
    chatDelivery.set(id,delivery);
    const run=async()=>{
      if(closed)return;
      try{
        const current=await read<SavedCommand>("commands",saved.id);guard();
        if(!current||current.signed.command.command_id!==id||current.status!=="pending"){
          finish();return;
        }
        await grant(trade);
        const receipt=await sendReceipt(current);
        finish();
        // Saving a seller message before payment opens is not publication.
        // Only the live transcript can confirm a later release.
        const held=receipt.trade?.state==="matched"&&JSON.parse(command.payload).holdForPayment;
        s.chatResult({id,trade,status:held?"held":"delivered"});
      }catch(error){
        if(closed)return;
        // Report a refusal only after the command owner committed it. Failed
        // terminal writes leave this exact command eligible for receipt retry.
        if(error instanceof SavedChatRefusal){
          finish();
          s.chatResult({id,trade,status:"refused",message:error.message});
        }else delivery.timer=setTimeout(dispatch,Math.min(500*2**delivery.attempt++,5000));
      }
    };
    // Deliver outside the save request. The composer handles either reply order.
    function dispatch(){
      const prior=sendingChat.get(trade);
      const next=prior?prior.then(run,run):run();
      sendingChat.set(trade,next);
      void next.finally(()=>{if(sendingChat.get(trade)===next)sendingChat.delete(trade);});
    }
    delivery.timer=setTimeout(dispatch,0);
  }
  async function sendChat(trade:Trade,text:string){
    const {member,terms}=await memberFor(trade);
    if(roleOf(trade,member.actor)==="seller"){
      const restriction=sellerChatRestriction(trade,terms);
      if(restriction)throw new WalletRefusal(restriction);
    }
    await admit(trade);
    return queueChat(trade,member.actor,text);
  }
  async function queueChat(trade:Trade,actor:string,text:string,approval?:string){
    if(!text.trim()||text.length>2000)throw new Error("Financial trade chat accepts up to 2,000 characters.");
    const value=text.trim(),salt=hex(crypto.getRandomValues(new Uint8Array(32)));
    const hold=trade.state==="matched"&&roleOf(trade,actor)==="seller";
    const saved=await saveChat(trade,{cipher:encryptTradeMessage(keys,trade,{text:value,salt}),
      commitment:chatCommitment(trade,actor,value,salt),...(approval&&{fundedOnly:true}),
      ...(hold&&{holdForPayment:details(trade).generation})},approval);
    resumeChat(saved);
    return {id:saved.signed.command.command_id};
  }
  async function markChatRead(id:string,seen:string[]){
    await call("chat",{id,actor:tradeActor(keys,id),seen});
  }
  async function chat(trade:Trade,withProof=false,after?:string,admissionOnly=false){
    const {member,terms}=await memberFor(trade);
    const frozen=["disputed","adjudicating"].includes(trade.state);
    const id=trade.id,actor=member.actor;
    if(frozen||withProof){
      const [escrowCheck,proofs]=await Promise.all([admit(trade),call<SignedTradeCommand[]>("chat",{id,all:true})]);
      return {messages:readTradeChat(keys,trade,actor,proofs,withProof),escrowCheck};
    }
    if(admissionOnly)return {messages:[],escrowCheck:await admit(trade)};
    const [escrowCheck,page]=await Promise.all([admit(trade),call<components["schemas"]["ChatPage"]>("chat",{id,actor,after})]);
    const {messages,pending,read,seen}=page;
    // A stale matched wallet can race publication. Never expose the other
    // trader's held ciphertext before checking the signed payment window.
    const beforePayment=trade.state==="matched"||trade.state==="cancelling"&&terms.cancellationState==="matched";
    if(beforePayment&&roleOf(trade,actor)==="buyer"&&messages.some(m=>m.command.actor!==actor))
      throw new TradeValidationError("Checking the latest escrow.");
    const known=new Set(messages.map(m=>m.command.command_id));
    for(const {command} of pending){
      if(command.actor!==actor||JSON.parse(command.payload).holdForPayment!==terms.generation)
        throw new TradeValidationError("The pending message belongs to a different trade.");
      known.add(command.command_id);
    }
    const held=pending.length;
    for await(const saved of pendingCommands<SavedCommand>({trade:id,actor,action:"chat"})){
      resumeChat(saved);
      if(!known.has(saved.signed.command.command_id))pending.push(saved.signed);
    }
    const rows=readTradeChat(keys,trade,actor,[...messages,...pending],false);
    for(let i=messages.length;i<rows.length;i++){
      rows[i].pending=true;
      if(i>=messages.length+held)Object.assign(rows[i],{localOnly:true});
    }
    return {messages:rows,chatReads:{read,seen},escrowCheck};
  }
  async function evidence(trade:Trade,statement:string,chatDisclosure:"all"|"none",retryRevision=true):Promise<Trade>{
    const {member:{actor},terms:d}=await memberFor(trade);verifyDispute(trade,d);
    if(trade.state!=="disputed"||d.ruling||d.priorRuling)throw new Error("Financial evidence is closed after a ruling.");
    if(d.evidence?.[actor])throw new Error("Your dispute statement was already shared and cannot be replaced.");
    if(!statement.trim())throw new Error("Write one statement for the platform before sharing it.");
    const chatIDs=chatDisclosure==="all"?[...(d.disputeTranscript??[])]:[];
    statement=statement.trim();
    const intent=recoveryDigest({dispute:d.dispute!.command.command_id,statement,chatDisclosure,chatIDs});
    const slot=`${trade.id}:evidence:${intent}`;
    let saved=await read<SavedCommand>("commands",slot);
    await grant(trade.id);
    if(!saved){
      const messages=chatDisclosure==="all"?(await chat(trade,true)).messages:[];
      const ciphers=encryptEvidence(keys,trade,{statement:statement.trim(),chatDisclosure,messages:messages.map(message=>({...message,proof:message.proof!}))});
      const command:TradeCommand={command_id:crypto.randomUUID(),actor,trade_id:trade.id,expected_revision:trade.revision,
        action:"evidence",payload:JSON.stringify({generation:d.generation,dispute:d.dispute!.command.command_id,chatDisclosure,chatIDs,ciphers}),network:NETWORK,coordinator:COORDINATOR};
      saved={id:slot,signed:{command,signature:signTrade(tradeCommandBytes(command),keys,trade.id)},status:"pending"};await writeCommand(saved,guard);
    }
    if(saved.receipt)return saved.receipt.trade;
    try{
      return (await sendReceipt(saved)).trade;
    }catch(error){
      if(commandConflict(error,"revision_changed")){
        // A definitive CAS rejection did not share anything. Keep the rejected
        // command and re-sign only the same ciphertext at the current revision.
        // Lost replies never reach this path and always retry the original bytes.
        const current=await call<Trade>("trade",{id:trade.id});verifyDispute(current);
        const latest=details(current);
        if(current.state==="disputed"&&!latest.ruling&&latest.generation===d.generation&&latest.dispute?.command.command_id===d.dispute!.command.command_id){
          const rejected=await read<SavedCommand>("commands",slot);guard();
          if(rejected?.status!=="rejected"||rejected.signed.signature!==saved.signed.signature)throw error;
          await writeCommand({...rejected,id:`${slot}:${saved.signed.command.command_id}`},guard);
          const command={...saved.signed.command,command_id:crypto.randomUUID(),expected_revision:current.revision};
          await writeCommand({id:slot,signed:{command,signature:signTrade(tradeCommandBytes(command),keys,trade.id)},status:"pending"},guard);
          if(retryRevision)return evidence(current,statement,chatDisclosure,false);
        }
      }
      throw error;
    }
  }
  function reconcile(){for(const writer of writers.values())writer.reconcile();}
  function verifiedStandingClosure(status:WindowStatus){
    const accepted=status.closure;
    if(!accepted)return;
    const head=openCoordinatorRecovery(keys,walletNetwork.arbiter,accepted.archive);
    const saved=head.record.payload.standingState as StandingWindowState|undefined;
    const signed=head.record.payload.signed as SignedTradeCommand|undefined;
    if(head.binding.phase!=="standing"||head.binding.operation_id!==accepted.command||!saved?.window?.closing||
      saved.window.closing.trade!==head.binding.trade_id||!signed||!sameRecoveryValue(saved.window.closing.payload,JSON.parse(signed.command.payload))||
      accepted.count!==status.count||accepted.count!==saved.window.closing.payload.count)
      throw new Error("The recovered reputation receipt does not match the approved update.");
    return saved;
  }
  // A withdrawal can be followed immediately by a new offer. Join the
  // background claim before asking for another proof or replaying its receipt.
  const claims=new Map<string,Promise<void>>();
  async function claimStanding(trade:Trade){
    guard();
    const actor=tradeActor(keys,trade.id);
    if(!closedTrade(trade,actor))return;
    const key=trade.id+":"+(trade.details?details(trade).generation:trade.revision);
    const pending=claims.get(key);
    if(pending)return pending;
    const work=closeStanding(trade,actor).finally(()=>claims.delete(key));
    claims.set(key,work);
    return work;
  }
  async function closeStanding(trade:Trade,actor:string){
    const owner=s.standing;
    const scope=await owner.statusProof(trade.id,actor);guard();
    if(!scope)return;
    const status=await call<WindowStatus|null>("trade",{id:trade.id,standing_actor:actor,standing_window:scope.proof});
    guard();
    if(!status)return;
    if(status.closed&&status.closure){
      const accepted=status.closure,saved=verifiedStandingClosure(status)!;
      await owner.recoverClosure(scope.generation,saved,accepted.signature?{count:accepted.count,signature:accepted.signature}:undefined);
      return;
    }
    const closing=await owner.observe(trade.id,actor,status,scope.generation);
    if(closing?.trade!==trade.id)return;
    try{await owner.complete(trade.id,await command(trade,"standing",closing.payload),closing.payload);}
    catch(error){
      if(commandConflict(error,"standing_changed"))await owner.failClosure(trade.id,closing.payload);
      throw error;
    }
  }
  async function retryStanding(id:string,retained?:Trade){
    guard();
    const trade=retained?.id===id&&closedTrade(retained,tradeActor(keys,id))?retained:await call<Trade>("trade",{id});
    return claimStanding(trade);
  }
  return {observeRead,observeSaleFill,review,start,action,sponsoredRenewal,observeMatch:decisions.observeMatch,observeMatchReceipt:decisions.observeMatchReceipt,followTrade,checkRenewal,recoverRecipient,recoverTakes,wakeTakeRecovery,sales,chat,sendChat,markChatRead,resumeChat,evidence,retryStanding,writer:writerFor,reconcile,
    claim:claimStanding,
    close:()=>{closed=true;sales.close();buyerPreview=undefined;decisions.close();pendingTakeRecovery.clear();for(const timer of delayedTakes.values())clearTimeout(timer);delayedTakes.clear();for(const delivery of chatDelivery.values())clearTimeout(delivery.timer);chatDelivery.clear();reviewing?.discardChallenge?.();reviewing=undefined;clearTradeScripts();for(const writer of writers.values())writer.close();writers.clear();}};
}
