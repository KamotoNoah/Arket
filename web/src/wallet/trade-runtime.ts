import type {TradeActionRequest} from "./types";
import {ownedContractHandler} from "./owned-contract";
import {coordinator,type ServiceOperation,type SavedServiceAttempt,type ServiceAccess} from "../service";
import {inactiveDraft,satsForFiat,validContractDescription,type OfferTerms} from "../trade/catalog";
import {depositSats,saleReserveIssue,validEconomics} from "../trade/terms";
import {verifyRate} from "../trade/rates";
import {makerFundingPolicy} from "../trade/payment-timing";
import {canRecoverOnchain,canSpendOffchain,collectContracts,contractSigner,Estimator,identityDescriptor,toOffchainInputFeeParams,VtxoScript} from "@arkade-os/sdk";
import {ed25519} from "@noble/curves/ed25519.js";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR,NETWORK,POLICY,hex,unhex,sats,sessionActorBytes,type Trade,type Receipt} from "../protocol";
import {CHAIN} from "../deployment";
import {
  canCancelEarly,
  renewalLocks,
  fundingClosurePlan,
  sellerFunded,
  chatCommitment,
  chatTranscriptDigest,
  details,
  tradeMembershipRequired,
  escrowRenewalPolicy,
  fundingTargets,
  escrowLockHistory, originalDisputeLocks, releaseApproval, renewedReleaseDigest, sameReleaseAfterRenewalApproval, verifyRenewedRelease,
  participant,
  payoutExecutor,
  payoutPeer,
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
  tradeCommandBytes,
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
  type TradeMember,
  disputeWindowOpen,
} from "../trade/model";
import {ESCROW_RENEWAL_WINDOW_MS,escrowSigner as escrowOperator,rotationTarget,currentEscrowRenewal,needsEscrowRenewal,needsFreshApproval,needsRenewedPayout,sameEscrowLocks,sameSignedFields} from "../trade/lifecycle";
import {psbtString, financialPSBT, selectedInputs} from "./psbt";
import {read,writeCommand,writeMember,pendingCommands,commandReceipts,exclusive,retainMatchReceipts,retainRestoredCommand} from "../trade/storage";
import {signTrade,tradeActor,tradeChatPublicKey,type WalletKeys} from "./keys";
import type {StandingOwner} from "./standing-store";
import {StandingClosurePending,type StandingWindowState,type WindowStatus} from "./standing-window";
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
  signTakeReturn,
  tradeConversationKey,
  tradeMembers
} from "./trade";
import {closedTrade,contributionProgress} from "../trade/view";
import {FundingAdmissionRefused, type FinancialOperation, type SubmitRecord, type FinancialJournal} from "./financial";
import {queueRecovery,recoveryRecord,saveRecovery,measured,recoveryDigest,localRecovery,sameRecoveryValue} from "./recovery-store";
import {verifyMatchReceipt,coordinatorRecovery,findStandingCheckpoint,openCoordinatorRecovery,verifyCoordinatorReceipt,type CoordinatorRecovery,type StoredCoordinatorRecovery} from "./coordinator-recovery";
import type {RecoveryOutbox} from "./recovery-outbox";
import {DEFAULT_OFFER_LIMITS,listingPolicyIssue,validOfferLimits} from "../trade/offer-limits";
import {walletNetwork,onchainAddress,observeArkFinalization,type connectArk} from "./ark";
import {serviceTiming} from "./timings";
import {offerAvailability} from "./command-admission";
import {FinancialPending,PairingObservationPending,PublishRefusal,WalletRefusal,type WalletReply,type WalletState} from "./types";
import {encryptEvidence} from "./dispute";
import {WriterSession} from "./writer";
import {loadRetainedEscrowInputs,retainedEscrowInputs} from "./boarding";
import {retireSale} from "./sale-reserve";
import {decodeRecovery,recoveryBundle} from "./recovery";

export type SavedCommand={transport?:SavedServiceAttempt;id:string;signed:SignedTradeCommand;status:"pending"|"done"|"rejected";receipt?:Receipt;inputsRefused?:true;takeRefresh?:DisputeRefresh};
function savedMatchPayload(command:TradeCommand):{take?:unknown;directFunding?:unknown;operation?:string;payout?:Payout}|undefined{
  if(command.action!=="match")return undefined;
  try{
    const payload=JSON.parse(command.payload);
    if(payload&&typeof payload==="object"&&!Array.isArray(payload))return payload;
  }catch{/* Unreadable commands remain indexed as pending. */}
}
// Unlock discovery and foreground retries classify the same persisted formats.
export function pendingCommandKind(command:TradeCommand){
  if(command.action!=="match")return "trade";
  const payload=savedMatchPayload(command);
  if(!payload)return "unreadable";
  if(payload.take)return "take";
  return payload.directFunding?"review":"unreadable";
}
// A restored reservation or standing claim keeps its exact signed bytes.
// Without a transport attempt it can wait for the active trade, a recipient
// summary, or its own retry owner. Local attempts still need full details.
export function needsPendingDetail(saved:SavedCommand){
  return !!saved.transport||!saved.signed.recovery||
    !["pair_bond","renew_escrow","standing"].includes(saved.signed.command.action);
}
class SavedChatRefusal extends Error {}
class RulingRevisionChanged extends Error {}
function chatRefused(error:unknown){
 const failure=error as {status?:number;code?:string};
 return failure?.status===409&&["chat_full","chat_closed","trade_state"].includes(failure.code??"");
}
function standingAdmissionRefused(error:unknown){
 const failure=error as {status?:number;code?:string}|undefined;
 return failure?.status===409&&failure.code==="standing_admission";
}
function availabilityRefused(error:unknown){
 const failure=error as {status?:number;code?:string};
 return !!failure.status&&failure.status>=400&&failure.status<500&&["revision_changed","trade_state","trade_terms"].includes(failure.code??"");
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
export function tradeCommands(keys:WalletKeys,sessionActor:string,guard:()=>void=()=>{},access:()=>Promise<ServiceAccess>=coordinator,onReceipt?:(trade:Trade,approval?:TradeCommand["action"])=>void,standingCheckpoint?:()=>Promise<StandingWindowState>,reserveInputs?:(points:ReturnType<typeof retainedEscrowInputs>,refused?:true)=>void|Promise<void>){
  async function call<T>(operation:ServiceOperation,payload:unknown={},recovery?:CoordinatorRecovery,lifetime?:AbortSignal):Promise<T>{
    guard();const started=performance.now(),channel=await access();guard();
    const response=await measured(keys.accountID,"service","service read "+operation,()=>operation==="trade"||operation==="chat"?
      channel.read(operation,payload,()=>grant((payload as {id:string}).id),guard):channel.send(channel.prepare(operation,payload),lifetime));
    guard();serviceTiming(response,performance.now()-started);
    const result=JSON.parse(response.payload);
    if(response.status>=400)throw Object.assign(new Error("Financial trade: "+(result?.message??"platform is unavailable; the exact operation is retained.")),{code:result?.code,status:response.status});
    if(recovery)verifyCoordinatorReceipt(recovery,response.recovery??null);
    return (response.status===204?undefined:result) as T;
  }
  async function grant(id:string){
    const channel=await access();guard();const actor=tradeActor(keys,id);
    await channel.grant(actor,nonce=>signTrade(sessionActorBytes(nonce,sessionActor,actor),keys,id),guard);
    guard();
  }
  async function saveCommand(trade:Trade,action:TradeCommand["action"],payload:unknown,packed:string,slot:string,onCreated?:()=>void){
    let saved=await read<SavedCommand>("commands",slot);
    guard();
    if(!saved){
      const command:TradeCommand={command_id:crypto.randomUUID(),actor:tradeActor(keys,trade.id),trade_id:trade.id,expected_revision:trade.revision,
        action,payload:packed,network:NETWORK,coordinator:COORDINATOR};
      const signed:SignedTradeCommand={command,signature:signTrade(tradeCommandBytes(command),keys,trade.id)};
      const sponsor=action==="renew_escrow"?(payload as {refresh?:DisputeRefresh}).refresh:undefined;
      const paid=!!sponsor?.feeSats;
      if(recoveryActions.has(action)||paid){
        let member=await read<TradeMember>("members",trade.id);
        guard();
        if(!member||member.actor!==command.actor)throw new Error("This trade's exact wallet terms must be saved before approval.");
        // A renewed draft signs a new escrow key. Bind the encrypted command
        // to that key without retiring the live membership before acceptance.
        if(action==="draft"){
          const {renewFrom,generation}=JSON.parse(packed);
          if(renewFrom){
            if(renewFrom!==member.generation||trade.maker!==member.actor||!generation||generation===renewFrom)
              throw new Error("The offer changed. Review its current deposit before renewing.");
            member={...member,generation};
          }
        }
        const value=payload as {operation?:string;payout?:{signedArkTx:string};preparation?:{response:{arkTxid:string}};locks?:{txid:string}[];standing?:{window?:unknown}};
        const operation=value.operation??value.preparation?.response.arkTxid??
          (value.payout?financialPSBT(value.payout.signedArkTx).id:value.locks?.[0]?.txid);
        // Publish announces an already observed output. Each writer phase
        // has its own archive record. The earlier funding reservation still
        // carries the exact submission before the writer sees it.
        const phases=operation&&action!=="publish"
          ?await localRecovery(keys.accountID,[`financial:${operation}:submit`,`financial:${operation}:finalize`]):[];
        const standingState=value.standing?.window?await standingCheckpoint?.():undefined;
        guard();
        if(value.standing?.window&&!standingState)throw new Error("The exact reputation recovery is missing.");
        const scope=paid?"renewal-sponsor":action==="pair_bond"&&trade.maker_role==="seller"?"seller-funding":undefined;
        const entity=scope?`${scope}:${trade.id}:${command.command_id}`:`command:${command.command_id}`;
        const data={protocol:"arket.market.v1",kind:"trade-command",member,signed,phases:phases.map(({event,parts})=>({event,...(parts?{parts}:{})})),...(standingState?{standingState}:{})};
        const inputs=scope?retainedEscrowInputs(entity,data):[];
        if(inputs.length&&!reserveInputs)throw new Error("The wallet cannot reserve the trade inputs.");
        // Each command has a unique ID. Validate the encrypted envelope before
        // committing an input reservation that could never reach admission.
        const bundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:NETWORK,entity,revision:1,parent:null,payload:data});
        const recovery=coordinatorRecovery(keys,walletNetwork.arbiter,{trade_id:trade.id,generation:member.generation,
          operation_id:command.command_id,phase:action,request_digest:hex(sha256(tradeCommandBytes(command)))},bundle);
        await saveRecovery(keys.accountID,{entity,...bundle,digest:recoveryDigest(data),pending:1,background:1},guard,null);
        guard();
        if(inputs.length){await reserveInputs!(inputs);guard();}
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
  async function command(trade:Trade,action:TradeCommand["action"],payload:unknown,retryRevision=true):Promise<Receipt>{
    await grant(trade.id);
    const packed=JSON.stringify(payload),slot=tradeCommandSlot({trade_id:trade.id,action,expected_revision:trade.revision,payload:packed});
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
      let issued:unknown;
      for await(const pending of pendingCommands<SavedCommand>({trade:trade.id,actor,action})){
        guard();
        if(pending.signed.recovery&&pending.signed.recovery.generation!==generation)continue;
        if(pending.signed.command.payload!==packed)throw new Error("Financial saved reputation claim differs from its exact request.");
        try{return await sendReceipt(pending);}catch(error){
          const code=(error as {code?:string}).code;
          if(code==="standing_issued"){issued=error;continue;}
          if(code!=="revision_changed")throw error;
        }
      }
      if(issued)throw issued;
    }
    let created=false;
    const saved=await saveCommand(trade,action,payload,packed,slot,()=>{created=true;});
    if(saved.receipt)return saved.receipt;
    try{return await sendReceipt(saved,created);}catch(error){
      if(!retryRevision||(error as {code?:string}).code!=="revision_changed")throw error;
      if(action==="release"&&(error as {status?:number}).status===409&&JSON.parse(packed).renewedRelease){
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
  async function post(trade:Trade,action:TradeCommand["action"],payload:unknown):Promise<Trade>{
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
      if(!(error instanceof RulingRevisionChanged))throw error;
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
  async function retainRefusal(saved:SavedCommand,error:unknown){
    const action=saved.signed.command.action,{code,status}=error as {code?:string;status?:number};
    if(action==="draft"&&JSON.parse(saved.signed.command.payload).renewFrom&&(
      availabilityRefused(error)||code==="trade_exists"&&status===409||code==="recovery_invalid"&&status===400)){
      await writeCommand({...saved,status:"rejected"},guard);guard();
      return true;
    }
    if(status===409&&(action==="release"&&code==="revision_changed"||
      action==="renew_escrow"&&code==="renewal_expired"&&!JSON.parse(saved.signed.command.payload).refresh?.feeSats)){
      await writeCommand({...saved,status:"rejected",transport:undefined},guard);guard();
      return true;
    }
    if(action==="accept_ruling"&&code==="revision_changed"&&status===409){
      await writeCommand({...saved,status:"rejected"},guard);guard();
      throw Object.assign(new RulingRevisionChanged((error as Error).message),{code,status:409});
    }
    if(action==="funding"&&standingAdmissionRefused(error)){
      await writeCommand({...saved,status:"rejected"},guard);guard();
      return true;
    }
    if(status===409&&(
      action==="renew_escrow"&&(code==="renewal_fee_changed"||code==="revision_changed")||
      action==="pair_bond"&&["revision_changed","funding_expired","pairing_inputs","financial_inputs_reserved"].includes(code??""))){
      const {command}=saved.signed,{refresh,securePrincipal}=JSON.parse(command.payload);
      const scope=action==="renew_escrow"&&refresh?.feeSats>0?"renewal-sponsor":action==="pair_bond"&&securePrincipal?"seller-funding":undefined;
      if(scope){
        const points=retainedEscrowInputs(`${scope}:${command.trade_id}:${command.command_id}`,{kind:"trade-command",signed:saved.signed});
        await writeCommand({...saved,status:"rejected",transport:undefined,inputsRefused:true},guard);guard();
        await reserveInputs?.(points,true);guard();
        return true;
      }
    }
    if(action==="match"&&JSON.parse(saved.signed.command.payload).take)return;
    if(["funding","match","complete","prepared","standing"].includes(action)&&code==="revision_changed"||action==="standing"&&["standing_issued","standing_changed"].includes(code??"")||action==="chat"&&chatRefused(error)){
      await writeCommand({...saved,status:"rejected"},guard);guard();
      if(action==="chat")throw new SavedChatRefusal(code==="chat_full"
        ?"This conversation has reached its size limit. Your unsent message is available to edit."
        :"The trade service declined this message. Your unsent message is available to edit.");
    }
  }
  async function lookupReceipt(saved:SavedCommand){
    const c=saved.signed.command;
    if(!saved.transport&&!(c.action==="match"&&JSON.parse(c.payload).take)&&
      !(saved.signed.recovery&&(c.action==="pair_bond"&&JSON.parse(c.payload).securePrincipal||
        c.action==="standing"&&JSON.parse(c.payload).standing?.window||
        (c.action==="withdraw"||c.action==="renew_escrow"||c.action==="cancel_early"||c.action==="return_cancelled")&&JSON.parse(c.payload).refresh)))return undefined;
    let receipt:Receipt;
    try{receipt=await call<Receipt>("receipt",saved.signed,saved.signed.recovery);}
    catch(error){if((error as {status?:number}).status===404)return undefined;throw error;}
    await writeCommand({...saved,status:"done",receipt},guard);
    guard();
    return receipt;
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
    try{
      const receipt=firstDispatch?undefined:await lookupReceipt(saved);
      if(receipt)return receipt;
    }catch(error){await retainRefusal(saved,error);throw error;}
    const first=!saved.transport;
    const sent=await dispatchSaved(saved);
    saved=sent.saved;
    const response=sent.response,result=JSON.parse(response.payload);
    if(response.status>=400){
      const error=Object.assign(new Error("Financial trade: "+result.message),{code:result.code,status:response.status});
      if(error.code==="take_unobserved"&&savedMatchPayload(saved.signed.command)?.take||
        error.code==="pairing_unobserved"&&saved.signed.command.action==="complete"){
        // Authenticated refusal happened before SQL admission; keep the command
        // pending but persist a new transport attempt before the next disclosure.
        await writeCommand({...saved,transport:undefined},guard);guard();
      }
      if(await retainRefusal(saved,error))throw error;
      const action=saved.signed.command.action;
      const batchApproval=action==="renew_escrow"||action==="withdraw"&&!!JSON.parse(saved.signed.command.payload).refresh;
      if((batchApproval||action==="accept_ruling")&&["trade_state","refresh_pending"].includes(error.code)){
        await writeCommand({...saved,transport:undefined},guard);guard();
      }
      if((offerAvailability(action)||action==="cancel_early"||action==="return_cancelled")&&availabilityRefused(error)||
        action==="pair_bond"&&["revision_changed","funding_expired"].includes(error.code)||
        batchApproval&&error.code==="revision_changed"){
        // A definitive refusal permits an explicit new transport attempt over
        // this same command. Unknown disclosure stays pending with exact bytes.
        await writeCommand({...saved,status:"rejected",transport:undefined},guard);guard();
      }
      throw error;
    }
    if(saved.signed.recovery)verifyCoordinatorReceipt(saved.signed.recovery,response.recovery??null);
    const receipt=result as Receipt;
    if(receipt?.trade)onReceipt?.(receipt.trade);
    await writeCommand({...saved,status:"done",receipt},guard);guard();
    if(first&&receipt?.trade&&onReceipt){
      const {action,actor,command_id}=saved.signed.command;
      // A late approval can succeed as a no-op after another branch won.
      if(action==="release"||action==="refund"||action==="accept_ruling"&&
        details(receipt.trade).rulingConsents?.[actor]?.command.command_id===command_id)onReceipt(receipt.trade,action);
    }
    return receipt;
  }
  async function saveChat(trade:Trade,payload:unknown){
    await grant(trade.id);
    return saveCommand(trade,"chat",payload,JSON.stringify(payload),`${trade.id}:chat:${crypto.randomUUID()}`);
  }
  async function send(saved:SavedCommand){return (await sendReceipt(saved)).trade;}
  // A command accepted before going offline can later receive a definitive
  // refusal. A newer trade alone never releases its inputs or resends it.
  async function reconcileReservation(saved:SavedCommand,trade:Trade,journal:FinancialJournal){
    const {command:c,recovery}=saved.signed,d=details(trade);
    if(saved.inputsRefused||!recovery||c.trade_id!==trade.id||recovery.generation!==d.generation||
      BigInt(c.expected_revision)>=BigInt(trade.revision))return;
    if(c.action==="pair_bond"){
      if(trade.maker_role!=="seller"||trade.maker!==c.actor||d.makerBondPaired||d.pairingConsent||d.outcome==="pairing")return;
    }else if(c.action!=="renew_escrow"||d.renewal?.command.command_id===c.command_id||
      d.readinessRenewal?.command.command_id===c.command_id||d.renewalHistory?.some(step=>step.consent.command.command_id===c.command_id))return;
    await grant(trade.id);
    try{await lookupReceipt(saved);}
    catch(error){
      const {status,code}=error as {status?:number;code?:string};
      if(c.action==="pair_bond"&&status===409&&code==="pairing_inputs"){
        if(!ed25519.verify(unhex(saved.signed.signature),tradeCommandBytes(c),unhex(c.actor)))
          throw new Error("The original seller approval could not be verified.");
        await journal.retireSellerPairing(saved.signed,guard);
      }
      if(!await retainRefusal(saved,error))throw error;
    }
  }
  async function resumeBatchApproval(trade:Trade,action:"renew_escrow"|"withdraw"|"cancel_early"|"return_cancelled"){
    const scope={trade:trade.id,actor:tradeActor(keys,trade.id),action};
    const revision=BigInt(trade.revision);
    const receipts=await commandReceipts<Receipt>(scope);
    guard();
    const newer=receipts.find(receipt=>BigInt(receipt.trade.revision)>revision);
    if(newer)return newer.trade;
    for await(const saved of pendingCommands<SavedCommand>(scope)){
      guard();
      const command=saved.signed.command,payload=JSON.parse(command.payload);
      if(!payload.refresh)continue;
      await grant(trade.id);
      if(command.expected_revision===trade.revision){
        const d=details(trade);
        if(payload.generation!==d.generation||!sameEscrowLocks(payload.locks,d.locks)||
          action==="renew_escrow"&&payload.dispute!==d.dispute?.command.command_id)
          throw new Error("The saved escrow batch approval differs from the current trade.");
        return send(saved);
      }
      try{
        const receipt=await lookupReceipt(saved);
        if(receipt&&BigInt(receipt.trade.revision)>revision)return receipt.trade;
      }catch(error){
        if(action==="renew_escrow"&&await retainRefusal(saved,error))continue;
        if(!availabilityRefused(error))throw error;
        await writeCommand({...saved,status:"rejected",transport:undefined},guard);
      }
    }
    guard();
  }
  async function completeArk(trade:Trade,operation:string){
    await grant(trade.id);
    const payload={operation},packed=JSON.stringify(payload);
    let pending:SavedCommand|undefined;
    for await(const value of pendingCommands<SavedCommand>({trade:trade.id,actor:tradeActor(keys,trade.id),action:"complete"}))
      if(value.signed.command.payload===packed){pending=value;break;}
    guard();
    async function submit(snapshot:Trade,saved?:SavedCommand){
      try{return saved?await send(saved):await post(snapshot,"complete",payload);}
      catch(error){
        if((error as {code?:string}).code==="pairing_unobserved"&&snapshot.state==="matched"&&details(snapshot).outcome==="pairing")
          throw new PairingObservationPending(snapshot);
        throw error;
      }
    }
    try{return await submit(trade,pending);}
    catch(error){
      if((error as {code?:string}).code!=="revision_changed")throw error;
      // Only a definitive rejection permits a command at a newer revision.
      // Lost responses retain the original signed command for receipt recovery.
      const current=await call<Trade>("trade",{id:trade.id}),original=details(trade),latest=details(current);
      if(current.id!==trade.id||latest.generation!==original.generation)
        throw new Error("Financial completion belongs to a different trade or generation. Retain the exact operation.");
      if(original.outcome==="pairing"&&latest.makerBondPaired&&
        original.pairingConsent&&latest.pairingConsent&&recoveryDigest(latest.pairingConsent)===recoveryDigest(original.pairingConsent)&&
        latest.locks.some(lock=>lock.role==="maker_bond"&&lock.txid===operation&&lock.vout===0))return current;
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

  async function availability(trade:Trade,action:"pause"|"resume"|"discard"){
    return exclusive(`arket.offer:${keys.accountID}:${trade.id}`,()=>changeAvailability(trade,action));
  }
  async function changeAvailability(trade:Trade,action:"pause"|"resume"|"discard"){
    guard();
    const actor=tradeActor(keys,trade.id),member=await read<TradeMember>("members",trade.id);guard();
    if(!member||member.actor!==actor||actor!==trade.maker)
      throw new Error("Financial offer availability needs its original maker and saved generation.");
    const d=details(trade);
    if(member.generation!==d.generation){
      verifyTradeConsent(trade,d);
      await memberForTerms(keys,member,trade,d);guard();
    }
    let pending:SavedCommand|undefined;
    for await(const saved of pendingCommands<SavedCommand>({trade:trade.id,actor})){
      guard();
      const command=saved.signed.command;
      if(!offerAvailability(command.action))continue;
      if(command.action!==action)
        return {pendingAvailability:[{id:trade.id,action:command.action,revision:command.expected_revision}]} satisfies WalletReply;
      pending=saved;break;
    }
    guard();
    try {
      if(pending){await grant(trade.id);guard();return {trade:await send(pending)};}
      return {trade:await post(trade,action,{generation:d.generation})};
    }catch(error){
      guard();
      if(availabilityRefused(error)){
        // The command owner retained the refusal. Read its current outcome;
        // never rebase or issue the opposite command automatically.
        guard();const current=await call<Trade>("trade",{id:trade.id});guard();
        return {trade:current,availabilityFailure:current.taker?"This offer was taken. Open the trade to continue.":
          action==="discard"?"This draft has reserved funding and cannot be deleted.":action==="resume"?"This offer could not be resumed. Check its current state and deposit before retrying.":"This offer changed before it could be paused. Check its current state."};
      }
      throw error;
    }
  }

 return {call,lookupReceipt,retainRefusal,sendReceipt,saveChat,saveCommand,grant,post,acceptRuling,command,completeArk,availability,resumeBatchApproval,reconcileReservation};
}
export function readTradeChat(keys:WalletKeys,trade:Trade,actor:string,messages:SignedTradeCommand[],withProof:boolean){
  const peer=actor===trade.maker?trade.taker:trade.maker;
  let conversation:Uint8Array|undefined;
  try{
    const decoded=messages.map(message=>{
      const c=message.command;
      if(c.trade_id!==trade.id||c.action!=="chat"||c.network!==NETWORK||c.coordinator!==COORDINATOR||![actor,peer].includes(c.actor)||!ed25519.verify(unhex(message.signature),tradeCommandBytes(c),unhex(c.actor)))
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
    const submit=op.stages.get("submit"),approval=submit?.stage==="submit"?submit.payment?.trade:undefined;
    const ownTrade=submit?.stage==="submit"?(submit.funding?.trade?.member.id??approval?.member.id):undefined;
    if(ownTrade&&ownTrade!==cancellationTrade?.trade.id)return false;
    if(returning&&submit?.stage==="submit")try{
      const inputs=selectedInputs(submit.request);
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

type Session={chatResult:(result:import("./types").ChatResult)=>void;keys:WalletKeys;device:Uint8Array;connection:Awaited<ReturnType<typeof connectArk>>;journal:FinancialJournal;
  outbox:RecoveryOutbox;sessionActor:string;standing:StandingOwner;access:()=>Promise<ServiceAccess>;
  archiveStanding?:(cursor:string)=>ReturnType<WriterSession["archive"]>;
  capture:(trade:Trade,member:TradeMember)=>void;
  enqueueTakeRecovery:(work:()=>Promise<void>)=>Promise<boolean>;
  currentProgress?:(id:string)=>Pick<NonNullable<WalletState["tradeProgress"]>,"stage"|"pending"|"funding"|"takeRecovery">|undefined;
  beforeFunding:()=>void;reservationsKnown:()=>boolean;
  progress:(id:string,stage:string,pending:boolean,funding?:boolean,trade?:Trade,takeRecovery?:NonNullable<WalletState["tradeProgress"]>["takeRecovery"])=>void;
  refresh:()=>Promise<void>};

// This is orchestration of the one wallet journal, outbox and writer transport.
// It has no separate spending queue, balance ledger, signer or retry engine.
export function tradeSession(s:Session){
  const {keys,connection,journal}=s,wallet=connection.wallet,admitted=new Set<string>();
  let closed=false;
  const guard=()=>{if(closed)throw new Error("Financial trade wallet session changed.");};
  let renewalReview:string|undefined;
  const emitProgress=s.progress;
  // One transient handoff from a newly verified approval, not a display cache.
  // A different approval or a resumed operation falls back to the exact read.
  let approvedPayout:Trade|undefined;
  const {call,lookupReceipt,retainRefusal,sendReceipt,saveChat,saveCommand,grant,post,acceptRuling,command,completeArk,resumeBatchApproval,reconcileReservation}=tradeCommands(keys,s.sessionActor,guard,s.access,(trade,action)=>{
    if(action){approvedPayout=trade;return;}
    // The worker clears progress on completion or failure. A later receipt
    // (including a chat acknowledgement) must never revive an old operation.
    const current=s.currentProgress?.(trade.id);
    if(!current?.pending)return;
    try{verifyTerms(trade);}catch{return;}
    emitProgress(trade.id,current.stage,true,current.funding,trade);
  },s.standing.checkpoint,async(points,refused)=>{
    if(!refused){journal.retainInputs(points);return;}
    const retained=await loadRetainedEscrowInputs(keys.accountID,keys.recovery);guard();
    for(const point of points)if(!retained.some(other=>other.txid===point.txid&&other.vout===point.vout))
      journal.retainedInputs.delete(`${point.txid}:${point.vout}`);
  });
  const writers=new Map<string,WriterSession>();
  function writerFor(trade:Trade){
    guard();
    const generation=details(trade).generation,scope=`${trade.id}:${generation}`;
    let writer=writers.get(scope);
    if(!writer){
      writer=new class extends WriterSession{
        protected override channel(){return s.access?s.access():super.channel();}
      }(keys,()=>closed?undefined:journal,()=>{},()=>{},()=>{},
        {trade_id:trade.id,generation,actor:tradeActor(keys,trade.id),authority:walletNetwork.arbiter},s.device);
      writers.set(scope,writer);
    }
    return writer;
  }
  async function authority(trade:Trade,operation?:string,freshContribution=false){
    guard();
    // SDK's pending flag can belong to this exact retained trade attempt.
    // New ordinary-input funding checks it in fundTrade; it cannot prohibit
    // resumption through the scoped writer and its fresh exact-input checks.
    if(!s.reservationsKnown())throw new Error("Financial restore this account's saved reservations before approving locked funds.");
    const writer=writerFor(trade);
    await writer.waitReconcile();guard();
    if(writer.freshDispatchFence(operation))return true;
    // A new draft or newly prepared take normally has no writer row yet. The coordinator
    // atomically checks fence zero and claims it, or reports an existing fence.
    if(freshContribution){
      try{
        await writer.command("claim","0");guard();
        return !!writer.dispatchFence(operation);
      }catch(error){
        if((error as {code?:string}).code!=="writer_stale")throw error;
      }
      guard();
    }
    let status=await writer.status();guard();
    if(status.active_operation){
      const id=status.active_operation;
      const [observed,submit]=await Promise.all([journal.saved(id,"observed"),journal.saved(id,"submit")]);
      guard();
      const terms=submit?.stage==="submit"?(submit.funding?.trade??submit.payment?.trade):undefined;
      if(observed?.stage==="observed"&&observed.arkTxid===id&&submit?.stage==="submit"&&submit.protocol==="arket.market.v1"&&
        terms?.member.id===trade.id&&terms.member.generation===details(trade).generation){
        try{
          status=await writer.command("reconcile",status.fence,id,"submit",recoveryDigest(submit.request));guard();
        }catch(error){
          if((error as {code?:string})?.code!=="writer_stale")throw error;
          status=await writer.status();guard();
        }
      }else if(id===operation&&!writer.owns(status)&&Date.parse(status.expires_at)<=Date.now()&&submit?.stage==="submit"){
        status=await writer.command("resume",status.fence,id,"submit",recoveryDigest(submit.request));guard();
      }
    }
    if(status.active_operation&&status.active_operation!==operation)return false;
    if(!status.active_operation&&(!writer.owns(status)||Date.parse(status.expires_at)<=Date.now()+90_000)){
      if(status.device&&!writer.owns(status)&&Date.parse(status.expires_at)>Date.now())return false;
      await writer.claim(status);guard();
    }
    return !!writer.dispatchFence(operation);
  }
  const members=new Map<string,TradeMember>();
  const verifiedPairings=new Set<string>();
  // One selected, unadmitted review. SDK allocation stays with its wallet;
  // no participant, command, standing use or reservation is created here.
  let reviewing:{scope:string;work:Promise<TradeMember>}|undefined;
  function reviewMember(trade?:Trade){
    guard();const scope=trade?`${trade.id}:${details(trade).generation}`:"draft";
    if(reviewing?.scope===scope)return reviewing.work;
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

  function requireIdle(cancellation?:TradeInput){
    requireTradeIdle(journal.operations.values(),keys,cancellation);
  }
  function verifyTerms(trade:Trade){
    const d=details(trade);
    verifyTradeConsent(trade,d,{wallet,operator:walletNetwork.signer.slice(2),arbiter:walletNetwork.arbiter,feeAddress:walletNetwork.feeAddress,delay:CHAIN.exitDelay,verifiedPairings});
    return d;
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
    if(!cached){await installTradeMember(wallet,keys,member);guard();}
    // The signed renewal already backs up its generation. Keep the original
    // receiving contract's backup intact, even while its upload is pending.
    if(changed){await writeMember(member);guard();}
    if(journal?.retainedInputs?.size&&checkedReservations.get(trade.id)!==trade.revision){
      if(d.paymentReadyAt)await restoreReservedCommands("renewal-sponsor",member,undefined,trade);
      if(member.actor===trade.maker&&trade.maker_role==="seller"&&!d.makerBondPaired&&!d.pairingConsent&&d.outcome!=="pairing")
        await restoreReservedCommands("seller-funding",member,undefined,trade);
      guard();checkedReservations.set(trade.id,trade.revision);
    }
    if(member.actor===trade.maker&&trade.maker_role==="seller"&&(
      d.directFunding?.autoPairSellerMaxSats&&!d.makerBondPaired&&["withdrawing","withdrawn","refunding","refunded"].includes(trade.state)||
      d.makerConsent.command.expected_revision!=="0"&&(!cached||changed))){
      const released=await retireSale(journal,trade,guard);guard();
      if(released)void s.refresh().catch(()=>{});
    }
    if(!cached||changed)members.set(trade.id,member);
    s.capture(trade,member);
    return member;
  };
  async function remember(member:TradeMember){
    if(member.protocol!=="arket.market.v1"||member.coordinator?.authority!==walletNetwork.arbiter||member.coordinator.network!==NETWORK)
      throw new Error("This saved trade belongs to another protocol or platform. Its records and reservations are retained.");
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
  async function person(member:TradeMember,appearance?:string){
    return measured(keys.accountID,member.id,"trade persona",async()=>{const identity=escrowSigner(keys,member);try{return {actor:member.actor,key:hex(await identity.signer.xOnlyPublicKey()),
      chat:tradeChatPublicKey(keys,member.id),address:member.address,payoutKey:member.params.pubKey,...(member.type==="delegate"?{payoutDelegate:member.params.delegatePubKey}:{}),
      bitcoinAddress:await onchainAddress(wallet.identity),...(appearance?{appearance}:{})};}finally{identity.raw.fill(0);}});
  }
  async function observedLocks(trade:TradeInput,allowRecoverable=false){
    const locks=details(trade).locks;
    if(!locks.length)return [];
    const {vtxos,page}=await wallet.indexerProvider.getVtxos({outpoints:locks.map(l=>({txid:l.txid,vout:l.vout}))});
    const now={timestamp:new Date()};
    if(page&&page.current<page.total||vtxos.length!==locks.length||locks.some(l=>!vtxos.some(v=>v.txid===l.txid&&v.vout===l.vout&&v.script===l.script&&v.value===l.value&&!v.assets?.length&&(canSpendOffchain(v,now)||allowRecoverable&&canRecoverOnchain(v,now)))))
      throw new Error("Financial trade exact funding is not currently eligible.");
    return vtxos;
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
      const [contract]=await collectContracts(wallet.contractRepository,{script:[script]});guard();
      if(!contract||!ownedContractHandler(contract.type,contract.params))continue;
      let fee=base;
      for(let i=0;i<4;i++){
        const change=coin.value-fee;
        if(change<Number(wallet.dustAmount))break;
        const priced=estimator.evaluate([...inputs,toOffchainInputFeeParams(coin)],[],
          [...outputs,{amount:BigInt(change),script}],[]).satoshis;
        if(!Number.isSafeInteger(priced)||priced<=0)break;
        if(priced===fee){
          const descriptor=typeof contract.metadata?.signingDescriptor==="string"?contract.metadata.signingDescriptor:await identityDescriptor(wallet.identity);
          guard();
          const manager=await wallet.getContractManager();
          const [input]=contract.type==="executor"&&manager.withOperatorKeyTweaks?
            await manager.withOperatorKeyTweaks([coin]):[coin];
          guard();
          return {expiry,fee,change,sponsor:{coin:input,script,feeSats:fee} satisfies EscrowRenewalSponsor,descriptor};
        }
        fee=priced;
      }
    }
    throw new Error("Financial No available wallet input can cover the Ark renewal fee and change.");
  }
  // A tab can close between retaining inputs and creating the command slot.
  async function restoreReservedCommands(scope:"seller-funding"|"renewal-sponsor",member:TradeMember,remaining?:string[],advanced?:Trade){
    for(const saved of await localRecovery(keys.accountID,`${scope}:${member.id}:`)){
      guard();
      const {payload}=decodeRecovery(keys.recovery,saved.event,saved.parts);
      const signed=payload.signed as SignedTradeCommand,command=signed.command;
      if(command.trade_id!==member.id||command.actor!==member.actor||(payload.member as TradeMember).generation!==member.generation)continue;
      const slot=tradeCommandSlot(command),existing=await read<SavedCommand>("commands",slot);guard();
      if(existing){
        if(advanced)await reconcileReservation(existing,advanced,journal);
        continue;
      }
      if(advanced&&BigInt(command.expected_revision)>=BigInt(advanced.revision))continue;
      const recovery=coordinatorRecovery(keys,walletNetwork.arbiter,{trade_id:member.id,generation:member.generation,
        operation_id:command.command_id,phase:command.action,request_digest:hex(sha256(tradeCommandBytes(command)))},saved);
      await retainRestoredCommand(slot,{...signed,recovery},guard);guard();
      if(advanced)await reconcileReservation({id:slot,signed:{...signed,recovery},status:"pending"},advanced,journal);
      remaining?.push(slot);
    }
  }
  async function sponsoredRenewal(trade:Trade,reviewID?:string){
    const requested=renewalReview;
    if(!reviewID)renewalReview=undefined;
    trade=await call<Trade>("trade",{id:trade.id});
    // memberFor authenticates the fresh terms including any dispute and ruling.
    const member=await memberFor(trade);guard();
    await restoreReservedCommands("renewal-sponsor",member);
    const retained=await resumeBatchApproval(trade,"renew_escrow");
    if(retained)return {trade:await checkSponsoredRenewalProgress(retained)};
    const d=details(trade),prior=d.renewal?.command;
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
    const signer=await contractSigner(wallet,plan.descriptor);guard();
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
      if(saved&&!saved.inputsRefused)try{await lookupReceipt(saved);}
      catch(error){await retainRefusal(saved,error);throw error;}
    }
    return updated;
  }
  async function admit(trade:Trade,purpose:"chat"|"paid"|"release"="chat"){
    const d=details(trade),dispute=!!d.dispute,partial=trade.state==="cancelling"&&d.cancellationState==="matched";
    if(purpose==="paid"&&(trade.state!=="funded"||roleOf(trade,tradeActor(keys,trade.id))!=="buyer"||!d.timingProof||!d.payout&&!d.readinessProof))throw new Error("Payment reporting requires verified payment readiness.");
    const matchedChat=purpose==="chat"&&trade.state==="matched"&&!!d.taker&&!!roleOf(trade,tradeActor(keys,trade.id));
    if(!d.payout&&!d.readinessProof&&!partial&&!dispute&&!matchedChat)throw new Error("Financial trade needs exact buyer authorization before chat.");
    // A txid does not commit PSBT signature/prevout metadata. Cache only this
    // exact authorization AND funding binding, not an altered hint with its id.
    const id=recoveryDigest({trade:trade.id,generation:d.generation,payout:d.payout,readiness:d.readinessProof,locks:d.locks});
    if(admitted.has(id)){
      if(purpose==="release")await observedLocks(trade);
      return;
    }
    await measured(keys.accountID,trade.id,"chat admission verification",async()=>{
      // Fresh Ark observation and immutable signature checks are independent.
      // Admit only after BOTH succeed; no check or recovery barrier is removed.
      await Promise.all([observedLocks(trade,purpose==="chat"&&Boolean(d.dispute||d.payout)),(async()=>{
        if(dispute){verifyDispute(trade,d);return;}
        if(d.payout){const plan=settlementPlan(trade,{parsed:d});validatePayoutBundle(plan,d.payout,payoutTemplate(wallet,plan),[participant(plan,"buyer",d).key]);}
        else if(d.readinessProof)originalDisputeLocks(trade,d);
        else if(partial){
          const plan=settlementPlan(trade,{outcome:"refund",parsed:d});
          validatePayoutBundle(plan,JSON.parse(d.cancellation!.command.payload).payout,payoutTemplate(wallet,plan),[]);
        }
      })()]);
    });admitted.add(id);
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
    if(!s.archiveStanding)return false;
    const expected=await owner.checkpoint();guard();
    return findStandingCheckpoint(keys,walletNetwork.arbiter,s.archiveStanding,async(binding,checkpoint)=>{
      const scope=await owner.statusProof(binding.trade_id,binding.actor,checkpoint);guard();
      if(!scope)return;
      const status=await call<WindowStatus|null>("trade",{id:binding.trade_id,standing_actor:binding.actor,standing_window:scope.proof.window});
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
  async function publish(trade:Trade,member:TradeMember){
    try{return await funding(trade,member);}
    catch(error){
      if(!(error instanceof FundingAdmissionRefused)||!standingAdmissionRefused(error.cause))throw error;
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
      throw new Error("Couldn’t verify the current offer. Reopen the trade to check its terms.");
    if(current.state!=="draft"||current.revision!==trade.revision||inactiveDraft(current)||
      details(current).generation!==member.generation||details(current).makerConsent.signature!==details(trade).makerConsent.signature)return current;
    try{return await funding(trade,member);}
    catch(error){
      if(error instanceof FundingAdmissionRefused&&standingAdmissionRefused(error.cause)&&error.retired)throw recoveryNeeded();
      throw error;
    }
  }
  async function funding(trade:Trade,member:TradeMember){
    const action="publish";
    return measured(keys.accountID,trade.id,action+" funding",async()=>{
    guard();s.beforeFunding();
    const savedOperation=[...journal.operations.values()].find(op=>{
      const submit=op.stages.get("submit");return op.status!=="refused"&&submit?.stage==="submit"&&submit.funding?.trade?.member.id===trade.id&&submit.funding.trade.member.generation===member.generation&&submit.funding.trade.action===action;
    });
    const savedSubmit=savedOperation?.stages.get("submit");
    if(!savedOperation&&trade.state==="draft"&&details(trade).operator!==walletNetwork.signer.slice(2))
      throw new Error("Ark changed its signing key. Create a new offer.");
    const retainedStanding=savedSubmit?.stage==="submit"?savedSubmit.funding?.trade?.standing:undefined;
    const standing=retainedStanding??await admitStanding(trade.id);
    emitProgress(trade.id,savedOperation?"Continuing your saved contribution":"Locking your deposit…",true,true,trade);
    let id:string,reserved:Trade|undefined;
    const execution={renewing:()=>emitProgress(trade.id,"Renewing your deposit before publishing…",true,true,trade),funding:async(id:string,saved:SubmitRecord)=>{
      // The locked funding command verifies this revision and exact outputs
      // before SDK submission. Restored operations still read current evidence.
      const reviewed=!savedOperation&&trade.state==="draft"?trade:undefined;
      reserved??=await fundingReady(id,saved,reviewed);
    }};
    if(!savedOperation){
      requireIdle(trade);
      const freshDraft=trade.state==="draft"&&member.actor===trade.maker;
      if(!await authority(trade,undefined,freshDraft))throw new Error("This trade is active on another device. Its saved operation is retained.");
      const targets=fundingTargets(trade,member.actor).map((t,vout)=>({...t,vout}));
      if(!targets.length)throw new Error("Financial trade contribution is already locked.");
      id=await connection.fundTrade(member,trade,targets,action,standing,execution);
    }else{
      id=savedOperation.id;
      if(savedOperation.status==="uncertain"){
        if(!await authority(trade,id))throw new Error("Continue this trade's exact saved contribution on its active device.");
        await connection.resume(id,execution);
      }
    }
    guard();
    // An observed phase replaces the journal entry during SDK resumption.
    const operation=journal.operations.get(id);
    if(!operation)throw new Error("Financial trade funding record is missing.");
    if(operation.status!=="observed")throw new Error("Financial trade must observe the exact saved contribution before cancellation or refund.");
    const submit=operation.stages.get("submit");
    if(submit?.stage!=="submit"||submit.funding?.trade?.member.id!==trade.id||submit.funding.trade.member.generation!==member.generation||submit.funding.trade.action!==action)
      throw new Error("Financial trade contribution is missing.");
    const locks=contributionLocks(id,submit,submit.funding);
    emitProgress(trade.id,"Publishing the offer…",true);
    // Marketplace admission is mandatory for the maker's publish, like the
    // taker's match: the same signed declaration rule, no silent omission.
    const result=await measured(keys.accountID,trade.id,"notify exact funding",async()=>{
      let base=reserved&&BigInt(reserved.revision)>BigInt(trade.revision)?reserved:trade;
      if(!reserved&&savedOperation){
        // A resumed observation might not run the SDK authorization hook.
        // Reconcile an already-disclosed notification before using a new row.
        const lockDigest=recoveryDigest({locks});
        for await(const saved of pendingCommands<SavedCommand>({trade:trade.id,actor:member.actor,action})){
          guard();
          if(recoveryDigest({locks:JSON.parse(saved.signed.command.payload).locks})!==lockDigest)continue;
          await grant(trade.id);
          return (await sendReceipt(saved)).trade;
        }
        const matches=(value:Trade)=>locks.every(lock=>details(value).locks.some(observed=>recoveryDigest(observed)===recoveryDigest(lock)));
        const pending=details(base).funding?.[member.actor];
        if(matches(base))return base;
        if(pending?.operation!==id||recoveryDigest({locks:pending.locks})!==lockDigest){
          base=await call<Trade>("trade",{id:trade.id});
          verifyTerms(base);
          if(matches(base))return base;
          const exact=details(base).funding?.[member.actor];
          if(exact?.operation!==id||recoveryDigest({locks:exact.locks})!==lockDigest)
            throw new FinancialPending("The saved contribution no longer matches the trade's exact funding reservation.");
        }
      }
      return post(base,action,{locks,standing});
    });
    guard();emitProgress(trade.id,result.state==="listed"?"Offer published":"Offer wasn’t published. Your deposit is still locked.",false,false,result);
    // Completion is already verified. Its UI notification does not wait for an
    // independent balance refresh/coordinator fence clear.
    void s.refresh().catch(()=>{});return result;
    });
  }
  function contributionLocks(id:string,submit:SubmitRecord,funding:NonNullable<SubmitRecord["funding"]>){
    const tx=financialPSBT(submit.request.signedArkTx);
    return funding.targets.map(t=>({role:t.binding.role,txid:id,vout:t.vout,value:t.value,script:hex(tx.getOutput(t.vout).script!)}));
  }
  async function fundingReady(id:string,saved:SubmitRecord,fresh?:Trade,onTakeSaved?:(command:SavedCommand,created:boolean)=>void){
    if(!saved.funding?.trade||saved.funding.trade.member.id!==saved.funding.trade.snapshot.id)
      throw new Error("Financial trade funding needs its exact saved request.");
    const locks=contributionLocks(id,saved,saved.funding);
    const funding=saved.funding.trade;
    if(funding.action==="take"){
      const candidate=funding.snapshot,member=funding.member,d=details(candidate),role=roleOf(candidate,member.actor);
      if(!d.taker||!d.directFunding||!d.acceptedRate||!role||!funding.standing)
        throw new Error("Financial direct take is missing its saved review.");
      const [,prepared]=await Promise.all([grant(candidate.id),(async()=>{
        for await(const item of pendingCommands<SavedCommand>({trade:candidate.id,actor:member.actor,action:"match"})){
          if(JSON.parse(item.signed.command.payload).operation===id)return {exact:item};
        }
        // A new take reaches this saved snapshot only after explicit acceptance in action().
        const payload={person:d.taker,principal:candidate.principal_sats,fiat:candidate.fiat_minor,currency:candidate.fiat_currency,
          paymentMethod:d.paymentMethod,paymentMethods:d.paymentMethods,paymentOptions:d.paymentOptions,latestMatchAt:d.latestMatchAt,swift:d.swift,reserve:d.reserve,publicDuration:d.publicDuration,rate:d.acceptedRate,premiumBps:d.premiumBps??0,
          policy:POLICY,economics:candidate.economics,window:d.window,directFunding:d.directFunding,
          acceptedDescription:d.contractDescription?d.makerConsent.signature:undefined,standing:funding.standing,generation:d.generation,locks,operation:id,
          take:{accountBinding:takeAccountBinding(keys.coordinationPublicKey,candidate.id,d.generation),role,rail:"ark",returnAddress:member.address},
          payout:await signTakeReturn(wallet,keys,member,candidate,locks)};
        guard();
        return {payload};
      })()]);
      let exact=prepared.exact;
      let created=false;
      if(!exact){
        const payload=prepared.payload!;
        const packed=JSON.stringify(payload);
        exact=await saveCommand(candidate,"match",payload,packed,tradeCommandSlot({trade_id:candidate.id,action:"match",expected_revision:candidate.revision,payload:packed}),()=>{created=true;});
      }
      // The reply to prepare can be lost too. Recovery starts with a status
      // read and still requires the same admission receipt and writer fence.
      guard();onTakeSaved?.(exact,created);
      let receipt:StoredCoordinatorRecovery;
      try{receipt=await call("take",{phase:"prepare",signed:exact.signed});}
      catch(error){throw fundingRefusal(error,"take_admission");}
      verifyCoordinatorReceipt(exact.signed.recovery!,receipt.signature);
      if(!await authority(candidate,id,created))throw new Error("Continue the exact take on its active device.");
      guard();return candidate;
    }
    const tradeID=saved.funding.trade.member.id,actor=saved.funding.trade.member.actor;
    const reviewed=fresh?.id===tradeID&&fresh.revision===funding.snapshot.revision&&
      details(fresh).generation===funding.member.generation?fresh:undefined;
    let current=reviewed??await call<Trade>("trade",{id:tradeID});
    verifyTerms(current);
    const d=details(current),pending=d.funding?.[actor];
    if(!locks.every(l=>d.locks.some(old=>recoveryDigest(old)===recoveryDigest(l)))){
      if(pending?.operation!==id||recoveryDigest({locks:pending.locks})!==recoveryDigest({locks})){
        try{current=await post(current,"funding",{operation:id,locks,standing:funding.standing});}
        catch(error){
          if((error as {code?:string}).code==="standing_admission")throw fundingRefusal(error,"standing_admission");
          if(!reviewed||!(error instanceof Error)||(error as {code?:string}).code!=="revision_changed")throw fundingRefusal(error,"funding_expired");
          current=await call<Trade>("trade",{id:tradeID});verifyTerms(current);
          const evidence=details(current),accepted=evidence.funding?.[actor];
          if(accepted?.operation===id&&recoveryDigest({locks:accepted.locks})===recoveryDigest({locks}))return current;
          // Do not retire an operation already evidenced in the trade.
          if(evidence.locks.some(lock=>lock.txid===id)||accepted?.operation===id)throw error;
          throw new FundingAdmissionRefused(error,guard);
        }
      }
    }
    emitProgress(current.id,(actor===current.taker?"Offer accepted. ":"")+contributionProgress(saved.funding.targets.map(t=>t.binding.role),current.maker_role),true,true,current);
    // Durable reservation cannot be removed until these exact outputs have
    // been independently observed. Cancellation refuses every pending deposit.
    return current;
  }
  function fundingRefusal(error:unknown,code:string){
    if(error instanceof Error&&(error as {status?:number}).status===409&&(error as {code?:string}).code===code)
      return new FundingAdmissionRefused(error,guard);
    return error;
  }
  async function settleFunding(trade:Trade,member:TradeMember){
    const d=details(trade),activeLocks=originalDisputeLocks(trade,d),pairedSource=d.makerBondPaired&&d.pairingConsent?JSON.parse(d.pairingConsent.command.payload).locks:undefined;
    const pending=d.funding?.[member.actor]?.operation;
    if(pending&&!journal.operations.has(pending)){
      // An observed contribution no longer needs an input reservation, but its
      // market notification can still be interrupted. Load only that exact ID.
      const saved=await journal.saved(pending,"submit");guard();
      if(saved?.stage!=="submit"||saved.protocol!=="arket.market.v1"||!saved.funding?.trade||
        saved.funding.trade.member.id!==trade.id||saved.funding.trade.member.actor!==member.actor||
        saved.funding.trade.member.generation!==d.generation||financialPSBT(saved.request.signedArkTx).id!==pending)
        throw new Error("Financial restore this trade's exact saved contribution before continuing.");
      await journal.prepareFunding(saved.request,saved.funding);guard();
    }
    for(const operation of journal.operations.values()){
      const submit=operation.stages.get("submit"),contribution=submit?.stage==="submit"?submit.funding:undefined;
      if(operation.status!=="refused"&&contribution?.trade?.member.id===trade.id&&contribution.trade.member.generation===member.generation&&contribution.trade.action!=="take"&&contribution.targets.some(t=>!activeLocks.some(l=>l.role===t.binding.role&&l.txid===operation.id&&l.vout===t.vout)&&
        !(t.binding.role==="maker_bond"&&Array.isArray(pairedSource)&&pairedSource.some((l:{txid:string;vout:number})=>l.txid===operation.id&&l.vout===t.vout))))
        return funding(trade,member);
    }
    return trade;
  }
  // Sync reconciles the first Take before membership checks. Keep only the IDs
  // of other commands so a later receipt lookup sees their current saved state.
  async function resumePendingTake(trade:Trade,actor:string,remaining?:string[]){
    const scope=remaining?{trade:trade.id,actor}:{trade:trade.id,actor,action:"match"};
    let accepted:Trade|undefined;
    for await(const saved of pendingCommands<SavedCommand>(scope)){
      if(!accepted&&saved.signed.command.action==="match"){
        const kind=pendingCommandKind(saved.signed.command);
        if(kind==="unreadable"&&remaining)throw new Error("Recover the exact take submission before continuing.");
        if(kind==="take"){
          accepted=await finishTake(saved,trade);
          if(!remaining)return accepted;
          continue;
        }
      }
      remaining?.push(saved.id);
    }
    return accepted;
  }

  async function* stillPending(ids:string[]){
    for(const id of ids){
      const saved=await read<SavedCommand>("commands",id);
      guard();
      if(saved?.status==="pending")yield saved;
    }
  }

  class AwaitingCoordinatorMatch extends FinancialPending {}
  const matchWaiters=new Map<string,{command:SavedCommand;wake:()=>void}>();
  function observeMatch(trade:Trade){
    const waiter=matchWaiters.get(trade.id);
    if(waiter&&confirmsTake(trade,waiter.command))waiter.wake();
  }
  async function finishTake(saved:SavedCommand,observedTrade?:Trade,createdHere=false):Promise<Trade>{
    const command=saved.signed.command;
    const payload=savedMatchPayload(command);
    if(!payload?.take||typeof payload.operation!=="string")
      throw new Error("Recover the exact take submission before continuing.");
    const {operation,payout}=payload;
    return exclusive(`arket.take:${keys.accountID}:${operation}`,async()=>{
      guard();
      const fresh=createdHere&&journal.operations.get(operation)?.status==="observed"&&!saved.transport&&!saved.signed.take_observation;
      const confirmed=observedTrade&&confirmsTake(observedTrade,saved);
      let decision:import("../api.gen").components["schemas"]["TakeStatus"]|undefined;
      if(!fresh){
        const latest=await read<SavedCommand>("commands",saved.id);guard();
        if(!latest||latest.signed.signature!==saved.signed.signature||!sameRecoveryValue(latest.signed.command,command))
          throw new FinancialPending("The saved Take changed. Reopen its current recovery record.");
        if(latest.status==="done"&&latest.receipt){
          verifyMatchReceipt(latest.signed,latest.receipt);
          return confirmed&&BigInt(observedTrade.revision)>=BigInt(latest.receipt.trade.revision)?observedTrade:latest.receipt.trade;
        }
        if(latest.status!=="pending")throw new FinancialPending("This Take has already finished.");
        saved=latest;
        await grant(command.trade_id);
        decision=await call("take",{phase:"status",signed:saved.signed});
        guard();
        if(decision?.state==="matched"){
          if(!decision.receipt)throw new Error("Missing exact Match receipt.");
          verifyMatchReceipt(saved.signed,decision.receipt);
          await retainMatchReceipts([{id:saved.id,signed:saved.signed,receipt:decision.receipt}],guard);guard();
          if(!confirmed){
            await memberFor(decision.receipt.trade);guard();
            emitProgress(command.trade_id,"Offer accepted",false,false,decision.receipt.trade);
          }
          return confirmed&&BigInt(observedTrade.revision)>=BigInt(decision.receipt.trade.revision)?observedTrade:decision.receipt.trade;
        }
        if(!decision||!["unknown","refused","prepared","return_authorized"].includes(decision.state))
          throw new Error("Unrecognized Take decision.");
        if(confirmed)return observedTrade;
      }
      if(observedTrade&&await retireRefusedTake(saved,operation))return observedTrade;
      const submit=journal.operations.get(operation)?.stages.get("submit")??await journal.saved(operation,"submit");
      guard();
      const funding=submit?.stage==="submit"?submit.funding?.trade:undefined;
      // A known refusal must retire the exact pending command before the
      // checks that authorize continued funding.
      if(!observedTrade&&funding?.action==="take"&&await retireRefusedTake(saved,operation))
        return funding.snapshot;
      if(submit?.stage!=="submit"||funding?.action!=="take"||funding.member.id!==command.trade_id||
        funding.member.actor!==command.actor||funding.snapshot.revision!==command.expected_revision||
        financialPSBT(submit.request.signedArkTx).id!==operation)
        throw new Error("Recover the exact take submission before continuing.");
      const {member,snapshot}=funding;
      const trade=observedTrade??snapshot;
      if(trade.id!==command.trade_id)throw new Error("Recover the exact take submission before continuing.");
      if(decision?.state==="refused"){
        const phase=await journal.phase(operation,"submit");guard();
        if(phase.record?.dispatch?.state==="prepared"&&!phase.record.dispatch.response){
          await journal.refuseAdmission(operation,submit,phase.record,guard);
          await retireRefusedTake(saved,operation);
          return trade;
        }
        // Restored or attempted dispatch needs independent evidence before releasing inputs.
        if(!await journal.observe(operation,observeArkFinalization,undefined,guard))
          throw new FinancialPending("Checking the exact contribution after its admission refusal.");
      }
      const createdAndObserved=createdHere&&journal.operations.get(operation)?.status==="observed";
      if(createdAndObserved)emitProgress(trade.id,"Confirming the match…",true);
      if(fresh)await grant(trade.id);
      let receipt:Receipt|null|undefined,releaseIdleWriter:(()=>Promise<unknown>)|undefined;
      try{
        // A known winner or saved batch already explains why this wallet is
        // checking the return. Replaying the funding phase could stall a
        // restored payer whose local finalize reply was lost.
        const returning=decision?.state==="return_authorized"||decision?.otherWinner||saved.takeRefresh||trade.taker&&trade.taker!==member.actor;
        const reconcileFunding=async()=>{
          const writer=writerFor(snapshot);
          await writer.waitReconcile();guard();
          const local=fresh?undefined:await journal.phase(operation,"submit");guard();
          // A rejected pre-dispatch attempt has no prospective writer grant.
          // Repeat its exact admission before asking that writer for status.
          let status=(fresh?writer.takeReconciled(operation):undefined)??
            (local?.record?.dispatch?.state==="prepared"?undefined:await writer.status());guard();
          if(!fresh&&!await journal.observe(operation,observeArkFinalization,undefined,guard)){
            if(status&&(status.active_operation&&status.active_operation!==operation||!await authority(snapshot,operation)))
              throw new FinancialPending("Checking your saved contribution. Your funds remain reserved.");
            try{await connection.resume(operation,{funding:fundingReady});}catch(error){
              if(await retireRefusedTake(saved,operation))return false;
              throw error;
            }
            guard();
            if(!await journal.observe(operation,observeArkFinalization,undefined,guard))
              throw new FinancialPending("Checking your saved contribution. Your funds remain reserved.");
            status=await writer.status();guard();
          }
          status??=await writer.status();guard();
          if(status.active_operation===operation){
            try{status=await writer.command("reconcile",status.fence,operation,"submit",recoveryDigest(submit.request));}
            catch(error){if((error as {code?:string}).code!=="writer_stale")throw error;status=await writer.status();}
          }
          if(!status.active_operation&&writer.owns(status)&&Date.parse(status.expires_at)>Date.now()){
            const fence=status.fence;
            releaseIdleWriter=()=>writer.command("release",fence);
          }
          if(!createdAndObserved)emitProgress(trade.id,"Confirming the match…",true);
          return true;
        };
        if(!returning){
          if(!await reconcileFunding())return trade;
          // Admission already gave the coordinator the exact Match consent.
          // Read its decision while the coordinator independently observes Ark.
          // Only the initial read-only match probes share this short wait.
          // The saved contribution continues in the background with the
          // full service deadline, including on slower relay connections.
          const foreground=fresh?AbortSignal.timeout(5_000):undefined;
          const readStatus=()=>call<import("../api.gen").components["schemas"]["TakeStatus"]>("take",
            {phase:"status",signed:saved.signed},undefined,foreground);
          const result=await (async()=>{
            if(!fresh)return readStatus();
            let wake!:()=>void;
            const update=new Promise<void>(resolve=>{wake=resolve;});
            const waiter={command:saved,wake};
            matchWaiters.set(trade.id,waiter);
            let timer:ReturnType<typeof setTimeout>|undefined;
            try{
              const first=await readStatus();
              if(!first.awaitingMatch||first.otherWinner)return first;
              timer=setTimeout(wake,750);
              await update;guard();
              return await readStatus();
            }finally{
              clearTimeout(timer);
              if(matchWaiters.get(trade.id)===waiter)matchWaiters.delete(trade.id);
            }
          })();
          if(result.state==="matched"){
            if(!result.receipt)throw new Error("Missing exact Match receipt.");
            verifyMatchReceipt(saved.signed,result.receipt);
            receipt=result.receipt;
            await retainMatchReceipts([{id:saved.id,signed:saved.signed,receipt}],guard);
          }else if(result.state==="unknown"||result.state==="refused"){
            throw new FinancialPending("Checking the original Take admission.");
          }else if(result.state==="prepared"&&!result.otherWinner&&result.awaitingMatch){
            void releaseIdleWriter?.().catch(()=>{});
            throw new AwaitingCoordinatorMatch("Waiting for the coordinator to observe the funded Take.");
          }
        }
      }catch(error){
        if(!["revision_changed","take_expired","offer_expired","trade_state","take_unobserved"].includes((error as {code?:string}).code??""))throw error;
      }
      if(receipt){
        verifyTerms(receipt.trade);
        s.capture(receipt.trade,member);
        emitProgress(trade.id,"Offer accepted",false,false,receipt.trade);
        // Match does not need an idle lease to expire. Start release only
        // after a verified win; a losing take can reuse its owned lease for
        // the exact return. The server rechecks the fence and idle state.
        void releaseIdleWriter?.().catch(()=>{});
        return receipt.trade;
      }
      if(!payout)throw new Error("Recover the exact take return before continuing.");
      const refund=financialPSBT(payout.signedArkTx),returnID=refund.id;
      const amount=sats(String(refund.getOutput(0).amount));
      if(!await journal.observe(returnID,observeArkFinalization,undefined,guard)){
        emitProgress(trade.id,`Returning your ${amount} sats…`,true,true,undefined,"returning");
        async function ordinaryReturn(approval?:Payout){
          // A restored writer can still be fenced to the original funding.
          // Join its exact observation before asking for the refund fence.
          if(journal.operations.get(operation)?.status==="uncertain")
            await journal.observe(operation,observeArkFinalization,undefined,guard);
          if(!await authority(snapshot,returnID))throw new Error("Continue the saved return on its active device.");
          if(approval)await connection.tradePayout(member,snapshot,approval,operation);
          else await connection.resume(returnID);
          if(!await journal.observe(returnID,observeArkFinalization,undefined,guard))throw new Error("Waiting for the exact Ark return.");
        }
        const retained=await journal.saved(returnID,"submit");guard();
        let needApproval=!retained||!!saved.takeRefresh||!!decision?.refresh||!!decision?.batch;
        if(!needApproval){
          try{await ordinaryReturn();}
          catch(error){
            const coins=await observedLocks(settlementPlan(snapshot,{locks:contributionLocks(operation,submit,submit.funding!),outcome:"early_refund",executor:roleOf(snapshot,member.actor)}),true);
            if(!coins.some(coin=>canRecoverOnchain(coin,{timestamp:new Date()})))throw error;
            needApproval=true;
          }
        }
        if(needApproval){
          type ReturnReply=Payout|{returned:string;commitment:string};
          const requestReturn=()=>call<ReturnReply>("take",{phase:"return",signed:saved.signed,...(saved.takeRefresh?{refresh:saved.takeRefresh}:{})});
          let approval:ReturnReply;
          try{
            if(decision?.batch)approval=decision.batch;
            else if(decision?.payout&&!saved.takeRefresh&&!retained){
              const locks=contributionLocks(operation,submit,submit.funding!);
              const coins=await observedLocks(settlementPlan(snapshot,{locks,outcome:"early_refund",executor:roleOf(snapshot,member.actor)}),true);
              approval=coins.some(coin=>canRecoverOnchain(coin,{timestamp:new Date()}))?await requestReturn():decision.payout;
            }else approval=await requestReturn();
          }
          catch(error){
            if((error as {code?:string}).code!=="take_batch_required"||saved.takeRefresh)throw error;
            const locks=contributionLocks(operation,submit,submit.funding!);
            const plan=settlementPlan(snapshot,{locks,outcome:"early_refund",executor:roleOf(snapshot,member.actor)});
            const coins=await observedLocks(plan,true);
            if(!coins.some(coin=>canRecoverOnchain(coin,{timestamp:new Date()})))throw error;
            const refresh=await signBatch(member,plan);
            saved={...saved,takeRefresh:refresh};
            await writeCommand(saved,guard);
            approval=await requestReturn();
          }
          if("returned" in approval){
            const locks=contributionLocks(operation,submit,submit.funding!);
            const {returned,commitment}=approval;
            if(!/^[0-9a-f]{64}$/.test(returned)||!/^[0-9a-f]{64}$/.test(commitment))throw new Error("Invalid batch return receipt.");
            const {vtxos,page}=await wallet.indexerProvider.getVtxos({outpoints:[...locks.map(({txid,vout})=>({txid,vout})),{txid:returned,vout:0}]});
            const expected=financialPSBT(payout.signedArkTx).getOutput(0);
            if(page&&page.current<page.total||vtxos.length!==locks.length+1||
              !locks.every(l=>vtxos.some(v=>v.txid===l.txid&&v.vout===l.vout&&v.script===l.script&&v.value===l.value&&v.settledBy===commitment))||
              !vtxos.some(v=>v.txid===returned&&v.vout===0&&v.script===hex(expected.script!)&&BigInt(v.value)===expected.amount&&!v.assets?.length&&v.commitmentTxIds?.includes(commitment)))
              throw new Error("Waiting for the original batch return.");
          }else{
            if(financialPSBT(approval.signedArkTx).id!==returnID)throw new Error("The platform returned a different take payout.");
            // Keep the prospective trade private to the payer's journal.
            await ordinaryReturn(approval);
          }
        }
      }
      await writeCommand({...saved,status:"rejected"},guard);
      emitProgress(trade.id,`This offer was unavailable. Your ${amount} sats have been returned.`,false,false,undefined,"returned");
      void s.refresh().catch(()=>{});
      return trade;
    });
  }
  async function retireRefusedTake(saved:SavedCommand,operation:string){
    if(journal.operations.get(operation)?.status!=="refused")return false;
    await writeCommand({...saved,status:"rejected"},guard);
    emitProgress(saved.signed.command.trade_id,"Offer not accepted. No funds were sent.",false,false,undefined,"refused");
    void s.refresh().catch(()=>{});
    return true;
  }
  const accepting=new Set<string>();
  const pendingTakeRecovery=new Map<string,number>();
  let scanTakeRecovery=false;
  let takeRecoveryPass:Promise<void>|undefined;
  let takeRecoveryWake=false;
  const delayedTakes=new Map<string,ReturnType<typeof setTimeout>>();
  function queueSavedTake(saved:SavedCommand){
    const command=saved.signed.command;
    if(pendingCommandKind(command)!=="take")return;
    try{
      if(!delayedTakes.has(saved.id)&&!pendingTakeRecovery.has(saved.id)&&command.actor===tradeActor(keys,command.trade_id))
        pendingTakeRecovery.set(saved.id,2_000);
    }catch{/* An unreadable identity cannot admit a take. */}
  }
  function checkingTake(saved:SavedCommand){
    const id=saved.signed.command.trade_id;
    const refund=saved.takeRefresh||s.currentProgress?.(id)?.takeRecovery==="returning";
    emitProgress(id,refund?"Checking your refund…":"Checking your saved contribution…",true,true,undefined,refund?"returning":"checking");
  }
  function recoverTakes(local?:SavedCommand[]){
    if(closed)return;
    if(local)for(const saved of local)queueSavedTake(saved);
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
            queueSavedTake(saved);
          }
        }
        for(const [id,delay] of pendingTakeRecovery){
          const admitted=await s.enqueueTakeRecovery(async()=>{
            let saved:SavedCommand|undefined;
            guard();
            try{
              saved=await read<SavedCommand>("commands",id);
              guard();
              if(saved?.status!=="pending")return;
              const command=saved.signed.command;
              if(accepting.has(command.trade_id)||command.actor!==tradeActor(keys,command.trade_id))return;
              await finishTake(saved);
            }catch(error){
              if(!closed&&saved)checkingTake(saved);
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
  async function prepared(current:Trade,plan:TradeInput,id:string){
    const final=await journal.saved(id,"finalize");guard();
    if(final?.stage!=="finalize"||final.request.arkTxid!==id)throw new Error("Financial trade finalization checkpoint is missing.");
    const preparation={response:final.response,checkpoints:final.request.finalCheckpointTxs};
    verifyPayoutPreparation(wallet,plan,preparation);
    const actor=tradeActor(keys,current.id);
    for await(const saved of pendingCommands<SavedCommand>({trade:current.id,actor,action:"prepared"})){
      guard();const payload=JSON.parse(saved.signed.command.payload);
      if(payload.operation!==id)continue;
      if(payload.generation!==details(current).generation||!sameRecoveryValue(payload.preparation,preparation))throw new Error("Financial saved preparation differs from its exact finalization.");
      const receipt=await sendReceipt(saved);guard();
      if(receipt.command_id!==saved.signed.command.command_id)throw new Error("Financial payout preparation receipt belongs to another command.");
      current=receipt.trade;plan=details(current).outcome==="early_refund"?settlementPlan(current,{outcome:"early_refund",actor}):settlementPlan(current);
    }
    if(!details(plan).preparation){
      current=await post(current,"prepared",{generation:details(current).generation,operation:id,preparation});guard();
      plan=details(current).outcome==="early_refund"?settlementPlan(current,{outcome:"early_refund",actor:tradeActor(keys,current.id)}):settlementPlan(current);
    }
    if(!sameRecoveryValue(details(plan).preparation,preparation))throw new Error("Financial stored payout preparation differs from the exact saved finalization.");
    verifyTerms(current);
    emitProgress(current.id,details(current).outcome==="early_refund"?"Returning your cancelled trade funds":details(current).outcome==="refund"?"Returning the trade amount and both deposits":`Completing the exact ${details(current).outcome==="dispute"?"ruling":"release"}`,true,false,current);
    return current;
  }
  function recoverRecipient(trade:Trade){
    return recoverRecipientPayouts(wallet,trade,tradeActor(keys,trade.id),journal,{
      member:()=>memberFor(trade),
      destination:()=>onchainAddress(wallet.identity),
      observe:async id=>{
        const observed=await journal.observe(id,observeArkFinalization,undefined,guard);guard();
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
      verifyReleaseConsent(plan,latest.released,latest);return prepared(current,plan,id);
    }
    if(original.outcome==="pairing"){
      const source=settlementPlan(current,{outcome:"pairing",parsed:d}),exact=source.details;
      if(current.state!=="matched"||d.outcome!=="pairing"||!d.released||financialPSBT(d.released.signedArkTx).id!==id||
        recoveryDigest({locks:exact.locks})!==recoveryDigest({locks:original.locks})||recoveryDigest({consent:d.pairingConsent})!==recoveryDigest({consent:original.pairingConsent}))
        throw new Error("Financial bond pairing authority changed. Retain its exact operation.");
      return;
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
      return; // The maker's own exit is already in the strict finalize barrier.
    }
    if(original.outcome==="dispute"){
      if(current.state!=="adjudicating"||!d.released||financialPSBT(d.released.signedArkTx).id!==id||!rulingConsent(current,tradeActor(keys,snapshot.id),d)||rulingUsesBitcoin(current,d))
        throw new Error("Financial ruling no longer authorizes this exact settlement.");
      verifyRuling(current,d.released,d);
    }
    return prepared(current,settlementPlan(current,{parsed:d}),id);
  }

  // An interruption can leave the market command pending after the journal
  // records a definitive pre-submission refusal.
  async function retireRefusedFunding(saved:SavedCommand){
    const id=JSON.parse(saved.signed.command.payload).operation;
    if(journal.operations.get(id)?.status!=="refused")return false;
    await writeCommand({...saved,status:"rejected"},guard);guard();
    return true;
  }

  async function checkRenewal(id:string,generation:string){
    const trade=await call<Trade>("trade",{id});
    if(trade.id!==id||details(trade).generation!==generation)throw new Error(tradeMembershipRequired);
    await memberFor(trade);
    return trade;
  }
  async function followTrade(trade:Trade){
    if(trade.state==="matched"||trade.state==="releasing"&&roleOf(trade,tradeActor(keys,trade.id))==="seller")return action({trade,action:"sync"});
    if(needsEscrowRenewal(trade)||needsRenewedPayout(trade)&&roleOf(trade,tradeActor(keys,trade.id))==="buyer")
      return action({trade,action:"renew_escrow"});
    // A verified update can reach the worker before an in-flight command's
    // reply. Recover receipts after the trade advances without sending a
    // matched-state command against a later state.
    const member=await memberFor(trade);
    for await(const saved of pendingCommands<SavedCommand>({trade:trade.id,actor:member.actor})){
      const action=saved.signed.command.action;
      if(!["match","funding","pair_bond","payout"].includes(action))continue;
      if(action==="funding"&&await retireRefusedFunding(saved))continue;
      if(saved.transport?.request.operation!=="command"&&!(action==="match"&&confirmsTake(trade,saved)))continue;
      await grant(trade.id);
      let receipt:Receipt|undefined;
      try{receipt=await lookupReceipt(saved);}
      catch(error){
        if(action!=="funding"||!standingAdmissionRefused(error))throw error;
        await retainRefusal(saved,error);continue;
      }
      if(receipt&&BigInt(receipt.trade.revision)>BigInt(trade.revision))trade=receipt.trade;
    }
    verifyTerms(trade);
    return trade;
  }

  function confirmsTake(trade:Trade,saved:SavedCommand){
    if(trade.id!==saved.signed.command.trade_id||trade.taker!==saved.signed.command.actor)return false;
    const accepted=details(trade).takerConsent;
    return accepted&&
      sameRecoveryValue(accepted.command,saved.signed.command)&&accepted.signature===saved.signed.signature;
  }

  async function sync(trade:Trade,member:TradeMember,securePrincipal=false,remaining?:string[]){
    if(trade.maker_role==="seller"&&member.actor===trade.maker&&trade.state==="matched"&&!details(trade).makerBondPaired&&journal.retainedInputs?.size)
      await restoreReservedCommands("seller-funding",member,remaining);
    // Resolve interrupted command receipts through the same durable owner.
    // A market hint may already show the accepted return, but it does not
    // acknowledge the local command. Never replace its bytes on reload.
    for await(const saved of remaining?stillPending(remaining):pendingCommands<SavedCommand>({trade:trade.id,actor:member.actor})){
      const action=saved.signed.command.action;
      if(action==="funding"&&await retireRefusedFunding(saved))continue;
      if(action==="match"){
        const kind=pendingCommandKind(saved.signed.command);
        if(kind==="unreadable")throw new Error("Recover the exact take submission before continuing.");
        if(kind==="take"){
          const result=await finishTake(saved,trade);
          if(BigInt(result.revision)>BigInt(trade.revision))trade=result;
        }
        continue;
      }
      if((action==="pair_bond"||action==="payout")&&trade.state!=="matched"){
        if(saved.transport?.request.operation==="command"){await grant(trade.id);await lookupReceipt(saved);}
        continue;
      }
      if(approvalReceiptActions.has(action)){
        if(saved.transport?.request.operation==="command"){
          let receipt:Receipt|undefined;
          try{receipt=await lookupReceipt(saved);}
          catch(error){
            if(!availabilityRefused(error))throw error;
            await writeCommand({...saved,status:"rejected",transport:undefined},guard);guard();
          }
          if(receipt&&BigInt(receipt.trade.revision)>BigInt(trade.revision)){
            if(receipt.trade.id!==trade.id||details(receipt.trade).generation!==member.generation)
              throw new Error("Financial approval receipt belongs to a different trade or generation.");
            verifyTerms(receipt.trade);
            trade=receipt.trade;
          }
        }
        continue;
      }
      if(!["draft","funding","publish","pair_bond","cancel_early","return_cancelled"].includes(action))continue;
      // A projection can arrive before the action's reply. Retain its original
      // command/receipt on reopen before considering any further contribution.
      await grant(trade.id);
      try{const receipt=await sendReceipt(saved);if(BigInt(receipt.trade.revision)>BigInt(trade.revision))trade=receipt.trade;}
      catch(error){if(!(action==="funding"&&standingAdmissionRefused(error))&&!availabilityRefused(error)&&!(action==="pair_bond"&&(error as {code?:string}).code==="funding_expired"))throw error;}
    }
    // memberFor already captured this trade for the worker's coalesced
    // recipient recovery. Its reads/saves never join this financial command.
    if(["completed","withdrawn","refunded","resolved"].includes(trade.state)){void s.refresh().catch(()=>{});return trade;}
    if(details(trade).rollover||trade.state==="withdrawing"&&details(trade).expiryReturn)return trade;
    if(trade.state==="withdrawing"&&member.actor===trade.maker&&!details(trade).released){
      await grant(trade.id);
      const updated=await call<Trade>("trade",{id:trade.id,withdrawal_progress:true});
      verifyTerms(updated);
      if(updated.state==="withdrawn")void s.refresh().catch(()=>{});
      return updated;
    }
    // An immutable Bitcoin authorization cannot resume the competing Ark
    // payout. Its own recovery/command owner observes the exact Bitcoin bytes.
    if(details(trade).bitcoin||
      trade.state==="adjudicating"&&currentEscrowRenewal(details(trade)))return trade;
    // A contribution can be observed in Ark before its market notification
    // succeeds (including a concurrent peer update). Resume its saved bytes and
    // register the same exact outputs against the current market revision.
    if(details(trade).outcome!=="pairing"&&details(trade).outcome!=="early_refund"){
      const funded=await settleFunding(trade,member);if(funded.revision!==trade.revision)return funded;
    }
    if(trade.state==="draft"||trade.state==="listed"||trade.state==="paused")return trade;
    // Release already has saved, verified input coverage on both devices.
    // A restored session must not regenerate exchange ciphertext or reopen
    // the closed funding phase before resuming its exact finalization.
    let canonical=trade;
    let activePlan=settlementPlan(trade);
    if(activePlan.outcome==="early_refund"){
      const leg=activePlan.details.earlyCancellation?.returns[member.actor];
      if(!leg||leg.observed)return trade;
      if(leg.batch){
        await grant(trade.id);
        const updated=await call<Trade>("trade",{id:trade.id,withdrawal_progress:true});
        verifyTerms(updated);
        if(details(updated).earlyCancellation?.returns[member.actor]?.observed)void s.refresh().catch(()=>{});
        return updated;
      }
      activePlan=settlementPlan(trade,{outcome:"early_refund",actor:member.actor,parsed:activePlan.details});
      trade=activePlan.snapshot();
    }
    let d=activePlan.details;
    const role=roleOf(activePlan,member.actor);
    let pairedInPass=false;
    let preSignedPayout:{locksDigest:string;payout:Payout}|undefined;
    const cap=d.directFunding?.autoPairSellerMaxSats;
    const automaticSale=!securePrincipal&&role==="seller"&&!!cap&&!saleReserveIssue(BigInt(cap),BigInt(trade.principal_sats));
    if(trade.state==="matched"&&!d.makerBondPaired&&d.outcome===undefined&&
      ((securePrincipal||automaticSale||d.directFunding?.autoPairBuyer&&role==="buyer")&&!!d.fundingDeadline&&Date.now()<d.fundingDeadline*1000)&&member.actor===trade.maker&&d.locks.some(lock=>lock.role==="taker_bond")&&Object.keys(d.funding??{}).length===0){
      if(automaticSale)verifyTerms(trade);
      requireIdle(activePlan);
      if(!await authority(trade))throw new Error("Financial trade is active on another device. Continue the saved deposit there.");
      await observedLocks(activePlan);
      const plan=settlementPlan(trade,{outcome:"pairing",parsed:d});
      const source={generation:d.generation,locks:plan.locks};
      emitProgress(trade.id,"Securing trade funds…",true,false,trade);
      if(trade.maker_role==="seller"){
        s.beforeFunding();
        const maker=escrowSigner(keys,member);
        let payout:Payout;
        try{
          payout=await connection.pairSale(member,plan,maker.signer,{automaticSale,renewing:()=>emitProgress(trade.id,"Renewing your trade funds…",true,true,trade)});
        }finally{maker.raw.fill(0);}
        guard();
        const operation=financialPSBT(payout.signedArkTx).id,securePrincipal=trade.principal_sats;
        const consent:TradeCommand={command_id:crypto.randomUUID(),actor:member.actor,trade_id:trade.id,expected_revision:trade.revision,
          action:"pair_bond",payload:JSON.stringify({...source,operation,securePrincipal}),network:NETWORK,coordinator:COORDINATOR};
        const pairingConsent={command:consent,signature:signTrade(tradeCommandBytes(consent),keys,trade.id)};
        trade=await post(trade,"pair_bond",{...source,payout,securePrincipal,pairingConsent});
      }else{
        trade=await post(trade,"pair_bond",{...source,payout:await signPayout(wallet,keys,member,plan)});
      }
      verifyTerms(trade);
      canonical=trade;
      activePlan=settlementPlan(trade);
      d=activePlan.details;
      pairedInPass=true;
      emitProgress(trade.id,"Securing trade funds…",true,false,trade);
    }
    if((trade.state==="releasing"||trade.state==="withdrawing"||trade.state==="refunding"||trade.state==="adjudicating"||d.outcome==="pairing")&&d.released){
      const released=d.released;
      const withdrawal=trade.state==="withdrawing"&&d.outcome==="withdrawal";
      const pairing=d.outcome==="pairing",executionPlan=pairing?settlementPlan(trade,{outcome:"pairing",parsed:d}):activePlan;
      if(withdrawal?member.actor===trade.maker:role===payoutExecutor(activePlan,d)){
        if(d.outcome==="dispute"&&!rulingConsent(activePlan,member.actor,d))return trade;
        const id=financialPSBT(released.signedArkTx).id;
        if(!(pairedInPass&&writerFor(trade).dispatchFence(id))&&!await authority(trade,id))throw new Error("Continue this trade's exact payout on its active device.");
        // Reservation-only startup omits observed operations. The saved exact
        // payout still owns market completion, even while display history waits.
        const retained=!pairedInPass&&(journal.operations.has(id)||!!await journal.saved(id,"submit"));guard();
        emitProgress(trade.id,pairing?"Securing trade funds…":withdrawal?"Returning your offer deposit":d.outcome==="refund"?"Returning the trade amount and both deposits":
          d.preparation?`Completing the exact ${d.outcome==="dispute"?"ruling":"release"}`:"Preparing the exact payout",true,false,canonical);
          let latestPrepared:Trade|undefined;
          const approval=pairedInPass&&pairing?canonical:
            !retained&&approvedPayout?.id===trade.id&&approvedPayout.revision===trade.revision&&approvedPayout.state===trade.state
              ?approvedPayout:undefined;
          if(approval)approvedPayout=undefined;
          const execution={payout:async(operation:string,snapshot:Trade)=>{
            latestPrepared=await ready(operation,snapshot,approval);
          }};
          if(retained)await connection.resume(id,execution);else{
            requireIdle(d.outcome==="early_refund"?canonical:d.outcome==="refund"||d.outcome==="dispute"?activePlan:undefined);
            if(pairing&&d.directFunding){
              verifyReleaseConsent(executionPlan,released);
            }
            const savedTimeoutReturn=d.earlyCancellation?.makerTimeout&&d.earlyCancellation.consent.command.actor===member.actor;
            const payout=pairing&&d.directFunding||savedTimeoutReturn?released:await signPayout(wallet,keys,member,executionPlan,released);
            if(pairing&&trade.maker_role==="buyer")validatePayoutBundle(executionPlan,payout,payoutTemplate(wallet,executionPlan),[d.maker.key,d.arbiter]);
            await connection.tradePayout(member,executionPlan,payout,undefined,execution);
          }
          if(latestPrepared&&BigInt(latestPrepared.revision)>BigInt(canonical.revision)){
            canonical=latestPrepared;
            if(!pairing){trade=latestPrepared;activePlan=settlementPlan(trade);d=activePlan.details;}
          }
        if(journal.operations.get(id)?.status==="observed"){
          // Exact payout observation authorizes completion. Balance display and
          // fence cleanup proceed independently, including with a slow indexer.
          void s.refresh().catch(()=>{});
          if(!pairing&&trade.state==="releasing")emitProgress(trade.id,"Confirming the release…",true,false,canonical);
          const canPreSign=pairing&&d.locks.length===2&&role==="buyer";
          let completed:Trade;
          if(canPreSign){
            const pairedOut=financialPSBT(released.signedArkTx).getOutput(0);
            const pairedLocks=d.locks.map(l=>l.role==="maker_bond"?{role:"maker_bond" as const,txid:id,vout:0,value:Number(pairedOut.amount),script:hex(pairedOut.script!)}:l);
            const preview=settlementPlan(canonical,{parsed:{...d,makerBondPaired:true as const,outcome:undefined,released:undefined,locks:pairedLocks}});
            const [done,signed]=await Promise.all([
              completeArk(canonical,id),
              measured(keys.accountID,trade.id,"buyer authorization",()=>signPayout(wallet,keys,member,preview)),
            ]);
            completed=done;
            preSignedPayout={locksDigest:recoveryDigest({locks:pairedLocks}),payout:signed};
          }else{
            completed=await completeArk(canonical,id);
          }
          guard();verifyTerms(completed);s.capture(completed,member);
          if(!pairing){
            emitProgress(trade.id,s.currentProgress?.(trade.id)?.stage??"Completing the exact release",false,false,completed);
            return completed;
          }
          trade=completed;
          // Only an uninterrupted seller approval can reuse this verified
          // completion for the next reservation. Restores read current terms.
          canonical=completed;
          activePlan=settlementPlan(trade);
          d=activePlan.details;
          emitProgress(trade.id,"Securing trade funds…",role==="buyer",false,completed);
        }
      }
    }
    if(trade.state==="matched"&&d.outcome===undefined&&d.locks.length===2&&d.makerBondPaired&&role===payoutPeer(activePlan,d)){
      return measured(keys.accountID,trade.id,"buyer authorization",async()=>{
      const expiry=pairedInPass?undefined:escrowExpiry(await observedLocks(activePlan));
      emitProgress(trade.id,"Securing trade funds…",true,false,trade);
      const preSigned=preSignedPayout?.locksDigest===recoveryDigest({locks:d.locks})?preSignedPayout.payout:undefined;
      const {payout,record}=await prepareBuyerApproval(wallet,keys,member,activePlan,journal,()=>onchainAddress(wallet.identity),guard,preSigned);
      // Both must finish before disclosing the buyer's authorization.
      const [,refresh]=await Promise.all([journal.checkpoint(record),signBatch(member,activePlan,undefined,expiry)]);
      guard();
      const funded=await post(trade,"payout",{payout,locks:d.locks,generation:d.generation,refresh});
      emitProgress(trade.id,"Securing trade funds…",false,false,funded);
      return funded;
      });
    }return canonical;
  }
  async function start(terms:OfferTerms){
    const {role,principal,minimum,fiat,minimumFiat,currency,paymentMethod,paymentMethods,publicDuration,appearance,rate,premiumBps=0,swift,reserve,window,contractDescription=""}=terms;
    const limits=walletNetwork.offerLimits??DEFAULT_OFFER_LIMITS;
    if(!validOfferLimits(limits))throw new Error("Refresh the market settings before creating an offer.");
    const issue=listingPolicyIssue(limits,currency,paymentMethods,premiumBps,publicDuration);
    if(issue||BigInt(fiat)>BigInt(limits.maxFiatMinor))throw new Error(issue??"The amount exceeds the current limit.");
    if(!validEconomics(terms.economics))throw new Error("The limits, fees or penalties are invalid. Review the offer again.");
    if(!validContractDescription(contractDescription))throw new Error("Enter a contract description of up to 1,000 characters.");
    verifyRate(rate,walletNetwork.arbiter,true);
    const fundingPolicy=makerFundingPolicy(paymentMethods,walletNetwork);
    const fundingWindow=terms.fundingWindow??fundingPolicy?.default;
    if(!fundingWindow||!fundingPolicy?.choices.includes(fundingWindow))throw new Error("Choose a supported maker funding window.");
    const cap=terms.autoPairSellerMaxSats;
    if(cap!==undefined&&(role!=="seller"||minimumFiat!==fiat||minimum!==principal||cap!==principal))
      throw new Error("Automatic funding needs a fixed offer and its exact sale limit.");
    if(!walletNetwork.arbiter)throw new Error("The marketplace platform is unavailable.");
    if(!s.reservationsKnown())throw new Error("Financial restore this account's saved reservations before starting a trade.");
    if(!/^[0-9a-f]{64}$/.test(appearance))throw new Error("Choose a valid fresh trade persona.");
    const candidate=reviewMember(),review=reviewing,member=await candidate,{id,generation}=member;await remember(member);
    emitProgress(id,"Preparing your offer",true);
    const draft={id,revision:"0"} as Trade;
    try{
      const result=await post(draft,"draft",{economics:terms.economics,makerRole:role,principal,minimum,fiat,minimumFiat,currency,paymentMethod,paymentMethods,paymentOptions:terms.paymentOptions,latestMatchAt:Math.floor(Date.now()/1000)+limits.draftLifetime+publicDuration,publicDuration,rate,premiumBps,policy:POLICY,generation,swift,reserve,window,
        directFunding:{fundingWindow,...(role==="buyer"?{autoPairBuyer:true}:{autoPairSellerMaxSats:cap})},contractDescription:contractDescription||undefined,person:await person(member,appearance)});
      if(reviewing===review)reviewing=undefined;return result;
    }finally{emitProgress(id,"Preparing your offer",false);}
  }
  async function fundTake(trade:Trade,prospect:Trade,member:TradeMember){
    const standing=await admitStanding(trade.id);
    const targets=fundingTargets(prospect,member.actor);
    emitProgress(trade.id,"Locking your funds…",true,true,trade);
    let savedTake:{command:SavedCommand;created:boolean}|undefined;
    try{
      const id=await connection.fundTrade(member,prospect,targets.map((target,vout)=>({...target,vout})),"take",standing,{
        funding:(id,record)=>fundingReady(id,record,undefined,(command,created)=>{savedTake={command,created};}),
      });
      if(!savedTake||savedMatchPayload(savedTake.command.signed.command)?.operation!==id)
        throw new Error("The exact take is saved. Continue it to verify the winning match.");
      return await finishTake(savedTake.command,trade,savedTake.created);
    }catch(error){
      if(error instanceof FundingAdmissionRefused){
        for await(const saved of pendingCommands<SavedCommand>({trade:member.id,actor:member.actor,action:"match"})){
          const operation=savedMatchPayload(saved.signed.command)?.operation;
          if(operation&&await retireRefusedTake(saved,operation))break;
        }
        if(error.retired&&(error.cause as {code?:string}).code==="take_admission")
          throw new WalletRefusal("The offer couldn’t be accepted. No funds were sent. Try again shortly.");
        throw error;
      }
      if(!savedTake)throw error;
      queueSavedTake(savedTake.command);
      checkingTake(savedTake.command);
      throw new FinancialPending("Checking your saved contribution in the background.",{cause:error});
    }
  }
  async function acceptOffer({trade,appearance,fiat,rate,paymentMethod:method,acceptedDescription}:TradeActionRequest):Promise<Trade>{
    emitProgress(trade.id,"Locking your funds…",true);
    const d=details(trade);
    if(!d.directFunding)throw new FinancialPending("This offer lacks signed funding terms. Its original records are retained.");
    const actor=tradeActor(keys,trade.id);
    const resumed=await resumePendingTake(trade,actor);
    if(resumed)return resumed;
    if(d.operator!==walletNetwork.signer.slice(2))throw new Error("Ark changed its signing key. Choose a new offer.");
    if(!appearance||!/^[0-9a-f]{64}$/.test(appearance))throw new Error("Choose a valid fresh trade persona.");
    if(!rate)throw new Error("Review the current exchange rate before accepting.");
    verifyRate(rate,d.arbiter,true);
    if(!method||!d.paymentMethods.includes(method))throw new Error("Choose one of this offer’s payment methods.");
    if(d.contractDescription&&acceptedDescription!==d.makerConsent.signature)
      throw new Error("Read and accept the maker’s instructions before locking funds.");
    verifyTerms(trade);
    const selected=selectTradeAmount(trade,fiat??trade.fiat_minor,rate,d);
    const candidate=reviewMember(trade),review=reviewing;
    const member=await candidate;
    const [,,takerPerson]=await Promise.all([remember(member),observedLocks(trade),person(member,appearance)]);
    const prospect={...selected,taker:member.actor,details:JSON.stringify({...details(selected),taker:takerPerson,paymentMethod:method})};
    if(reviewing===review)reviewing=undefined;
    accepting.add(trade.id);
    try{return await fundTake(trade,prospect,member);}
    finally{accepting.delete(trade.id);wakeTakeRecovery();}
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
    if(action==="cancel_early"?(fundingClosure?!closure:!canCancelEarly(trade,member.actor,d)):
      d.outcome!=="early_refund"||d.earlyCancellation?.consent.command.actor===member.actor||!!d.earlyCancellation?.returns[member.actor])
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
    if(closure){
      const payout=JSON.parse(d.takerConsent!.command.payload).payout as Payout;
      validatePayoutBundle(plan,payout,payoutTemplate(wallet,plan),[d.taker!.key]);
      return post(trade,"cancel_early",{makerTimeout:true,generation:d.generation,previousState:trade.state,locks:d.locks,payout});
    }
    const template=payoutTemplate(wallet,plan);
    return post(trade,action,{generation:d.generation,previousState:trade.state,locks:d.locks,
      payout:{signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)}});
  }
  async function cooperativeRefund(trade:Trade,member:TradeMember,action:"cancel"|"refund"):Promise<Trade>{
    trade=await call<Trade>("trade",{id:trade.id});verifyTerms(trade);
    trade=await settleFunding(trade,member);
    requireIdle(trade);
    const d=details(trade);
    if(Object.keys(d.funding??{}).length)throw new Error("Financial trade must reconcile every reserved deposit before constructing its refund.");
    if(!await authority(trade))throw new Error("This trade is active on another device. Its saved operation is retained.");
    await observedLocks(trade);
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
    if(retained){verifyTerms(retained);return sync(retained,member);}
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
    const d=details(trade);if(trade.state!=="payment_sent"||roleOf(trade,member.actor)!="seller")throw new Error("Financial trade needs the buyer's exact payout authorization.");
    return measured(keys.accountID,trade.id,"seller release consent",async()=>{
      await admit(trade,"release");
      if(d.payout)return post(trade,"release",releaseApproval(d.payout));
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
      if((error as {code?:string}).code!=="revision_changed")throw error;
      const latest=await call<Trade>("trade",{id:trade.id});verifyTerms(latest);
      if(needsEscrowRenewal(latest))throw error;
      return latest;
    }
  }
  async function action(request:TradeActionRequest):Promise<Trade>{
    let {trade}=request;
    const {action,fundingClosure=false}=request;
    if(action==="match"){
      return acceptOffer(request);
    }
    let remaining:string[]|undefined;
    if(action==="sync"){
      const actor=tradeActor(keys,trade.id);
      remaining=[];
      const accepted=await resumePendingTake(trade,actor,remaining);
      if(accepted){
        if(accepted.taker!==actor)return accepted;
        if(BigInt(accepted.revision)>BigInt(trade.revision))trade=accepted;
      }
    }
    const member=await memberFor(trade);
    if(action==="renew_offer"){
      const d=details(trade),rate=request.rate;
      if(d.operator!==walletNetwork.signer.slice(2))throw new Error("Ark changed its signing key. Create a new offer.");
      const direct=["listed","paused"].includes(trade.state)&&!d.outcome;
      if(!direct&&(trade.state!=="withdrawn"||d.outcome!=="withdrawal")||trade.maker!==member.actor||trade.taker||d.taker||!d.publicUntil||Date.now()<d.publicUntil*1000||!rate||rate.currency!==trade.fiat_currency)
        throw new Error("Renewal needs the returned deposit and a current offer price.");
      verifyRate(rate,d.arbiter,true);
      const limits=walletNetwork.offerLimits??DEFAULT_OFFER_LIMITS;
      if(!validOfferLimits(limits)||listingPolicyIssue(limits,trade.fiat_currency,d.paymentMethods,d.premiumBps??0,d.publicDuration)||
        BigInt(trade.maximum_fiat_minor!)>BigInt(limits.maxFiatMinor)||!sameSignedFields(trade.economics,walletNetwork.economics))
        throw new Error("Trade limits, fees or deposits have changed. Create a new offer to review the current terms.");
      requireIdle(trade);
      if(!direct)await claimStanding(trade);
      if(!await authority(trade))throw new Error("Continue this offer on its active device.");
      const replacement={...member,generation:crypto.randomUUID()};
      const {payout:_priorPayout,...previous}=JSON.parse(d.makerConsent.command.payload);
      const payload={...previous,renewFrom:d.generation,generation:replacement.generation,rate,
        minimum:satsForFiat(d.minimumFiat,rate,d.premiumBps),principal:satsForFiat(trade.maximum_fiat_minor!,rate,d.premiumBps),
        latestMatchAt:Math.floor(Date.now()/1000)+limits.draftLifetime+d.publicDuration,person:await person(replacement,d.maker.appearance)};
      // A relisting signs a new generation. It cannot spend the old sale reserve.
      if(d.directFunding?.autoPairSellerMaxSats)payload.directFunding={fundingWindow:d.directFunding.fundingWindow};
      if(direct){
        if(depositSats(BigInt(payload.principal),trade.economics)!==BigInt(trade.maker_bond_sats))
          throw new Error("The current price changes the deposit. Withdraw it to renew at the new price.");
        const template=rolloverTemplate(wallet,trade,{...d,generation:replacement.generation,maker:payload.person,latestMatchAt:payload.latestMatchAt});
        const {signer,raw}=escrowSigner(keys,member);
        try{
          payload.payout={signedArkTx:psbtString(await signer.sign(template.arkTx)),
            checkpointTxs:await Promise.all(template.checkpoints.map(async cp=>psbtString(await signer.sign(cp)))),
            pendingProof:psbtString(await signer.sign(template.proof))};
        }finally{raw.fill(0);}
      }
      const draft=await post(trade,"draft",payload);
      if(draft.id!==trade.id||draft.state!=="draft"||details(draft).generation!==replacement.generation)throw new Error("Renewed offer changed. Check its current terms.");
      const renewed=await memberFor(draft);
      return direct?draft:publish(draft,renewed);
    }
    const terms=details(trade),expected=member.actor===trade.maker?terms.maker:terms.taker,
      own=await person(member,expected?.appearance);
    if(!expected||!sameSignedFields(own,expected))throw new Error("Financial trade changed this wallet's exact keys or payout destination.");
    if(action==="lock"){
      const d=details(trade);
      if(d.directFunding&&trade.state==="matched"&&!d.makerBondPaired&&!d.outcome&&member.actor===trade.maker&&trade.maker_role==="seller"){
        if(!d.fundingDeadline||Date.now()>=d.fundingDeadline*1000)throw new Error("The funding window has ended.");
        return sync(trade,member,true);
      }
    }
    if(action==="publish")return publish(trade,member);
    if(action==="lock")return sync(trade,member);
    if(action==="sync"&&member.actor===trade.taker&&trade.state==="matched"){
      const d=details(trade);
      if(d.outcome==="pairing"&&d.pairingConsent){
        verifyTerms(trade);
        const operation=d.released?financialPSBT(d.released.signedArkTx).id:JSON.parse(d.pairingConsent.command.payload).operation;
        const paired=await completeArk(trade,operation);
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
    if((renewing||action==="sync")&&trade.state==="funded"&&roleOf(trade,member.actor)==="buyer"){
      if(renewing)await memberFor(trade);
      const plan=settlementPlan(trade),d=plan.details;
      if(needsRenewedPayout(trade,d)){
        originalDisputeLocks(trade,d);
        await observedLocks(plan);
        const {payout,record}=await prepareBuyerApproval(wallet,keys,member,plan,journal,()=>onchainAddress(wallet.identity),guard);
        await journal.checkpoint(record);
        guard();
        return post(trade,"replace_payout",{generation:d.generation,locks:d.locks,payout});
      }
    }
    if(renewing)return trade;
    if(action==="accept_ruling")return acceptRuling(trade,member.actor);
    if(action==="paid"){
      await admit(trade,"paid");
      const d=details(trade);
      return post(trade,"paid",{renewedRelease:renewedReleaseDigest(trade,d)});
    }
    if(action==="decline"||action==="retract")return post(trade,action,{});
    if(action==="cancel_early"||action==="return_cancelled")return earlyReturn(trade,member,action,fundingClosure);
    if((action==="release"||action==="cancel"||action==="refund")&&rotationTarget(terms))
      throw new Error("Wait for escrow to finish renewing before approving this payout.");
    if(action==="cancel"||action==="refund")return cooperativeRefund(trade,member,action);
    if(action==="withdraw"){
      const updated=await withdrawListing(trade,member);
      if(details(trade).directFunding?.autoPairSellerMaxSats&&["withdrawing","withdrawn"].includes(updated.state)){
        verifyTerms(updated);
        await retireSale(journal,trade,guard);
        void s.refresh().catch(()=>{});
      }
      return updated;
    }
    if(action==="release")return releasePayment(trade,member);
    if(action!=="sync")throw new Error("Unknown settlement action.");
    const resume=()=>sync(trade,member,false,remaining);
    return ["releasing","withdrawing","refunding"].includes(trade.state)?measured(keys.accountID,trade.id,"release resumption",resume):resume();
  }
  // This is delivery state for the existing command owner. The store owns
  // authority and bytes; this map joins in-flight work and its retry timer.
  const chatDelivery=new Map<string,{timer?:ReturnType<typeof setTimeout>;attempt:number}>();
  function resumeChat(saved:SavedCommand){
    const command=saved.signed.command,id=command.command_id,trade=command.trade_id;
    guard();
    if(command.action!=="chat"||command.actor!==tradeActor(keys,trade)||chatDelivery.has(id))return;
    const delivery={attempt:0,timer:undefined as ReturnType<typeof setTimeout>|undefined};
    chatDelivery.set(id,delivery);
    const run=async()=>{
      if(closed)return;
      try{
        const current=await read<SavedCommand>("commands",saved.id);guard();
        if(!current||current.signed.command.command_id!==id||current.status!=="pending"){
          chatDelivery.delete(id);return;
        }
        await grant(trade);
        await sendReceipt(current);
        chatDelivery.delete(id);
        s.chatResult({id,trade,status:"delivered"});
      }catch(error){
        if(closed)return;
        // Report a refusal only after the command owner committed it. Failed
        // terminal writes leave this exact command eligible for receipt retry.
        if(error instanceof SavedChatRefusal){
          chatDelivery.delete(id);
          s.chatResult({id,trade,status:"refused",message:error.message});
        }else delivery.timer=setTimeout(()=>void run(),Math.min(500*2**delivery.attempt++,5000));
      }
    };
    // Let the save response reach the composer before any outcome event.
    delivery.timer=setTimeout(()=>void run(),0);
  }
  async function sendChat(trade:Trade,text:string){
    const member=await memberFor(trade);
    if(trade.state==="matched"&&roleOf(trade,member.actor)==="seller"&&!sellerFunded(trade,details(trade)))throw new Error("Fund escrow before sending a message.");
    await admit(trade);
    if(!text.trim()||text.length>2000)throw new Error("Financial trade chat accepts up to 2,000 characters.");
    const value=text.trim(),salt=hex(crypto.getRandomValues(new Uint8Array(32)));
    const saved=await saveChat(trade,{cipher:encryptTradeMessage(keys,trade,{text:value,salt}),
      commitment:chatCommitment(trade,member.actor,value,salt)});
    resumeChat(saved);
    return {id:saved.signed.command.command_id};
  }
  async function chat(trade:Trade,withProof=false,after?:string,admissionOnly=false){
    const member=await memberFor(trade);
    const frozen=["disputed","adjudicating"].includes(trade.state);
    const [,messages]=await Promise.all([admit(trade),admissionOnly&&!frozen&&!withProof?[]:call<SignedTradeCommand[]>("chat",{id:trade.id,all:withProof||frozen,after:withProof||frozen?undefined:after})]);
    if(!withProof)for await(const saved of pendingCommands<SavedCommand>({trade:trade.id,actor:member.actor,action:"chat"}))resumeChat(saved);
    return readTradeChat(keys,trade,member.actor,messages,withProof);
  }
  async function evidence(trade:Trade,statement:string,chatDisclosure:"all"|"none",retryRevision=true):Promise<Trade>{
    const {actor}=await memberFor(trade);verifyDispute(trade);
    if(trade.state!=="disputed"||details(trade).ruling||details(trade).priorRuling)throw new Error("Financial evidence is closed after a ruling.");
    const d=details(trade);
    if(d.evidence?.[actor])throw new Error("Your dispute statement was already shared and cannot be replaced.");
    if(!statement.trim())throw new Error("Write one statement for the platform before sharing it.");
    const chatIDs=chatDisclosure==="all"?[...(d.disputeTranscript??[])]:[];
    statement=statement.trim();
    const intent=recoveryDigest({dispute:d.dispute!.command.command_id,statement,chatDisclosure,chatIDs});
    const slot=`${trade.id}:evidence:${intent}`;
    let saved=await read<SavedCommand>("commands",slot);
    await grant(trade.id);
    if(!saved){
      const messages=chatDisclosure==="all"?await chat(trade,true):[];
      const ciphers=encryptEvidence(keys,trade,{statement:statement.trim(),chatDisclosure,messages:messages.map(message=>({...message,proof:message.proof!}))});
      const command:TradeCommand={command_id:crypto.randomUUID(),actor,trade_id:trade.id,expected_revision:trade.revision,
        action:"evidence",payload:JSON.stringify({generation:d.generation,dispute:d.dispute!.command.command_id,chatDisclosure,chatIDs,ciphers}),network:NETWORK,coordinator:COORDINATOR};
      saved={id:slot,signed:{command,signature:signTrade(tradeCommandBytes(command),keys,trade.id)},status:"pending"};await writeCommand(saved,guard);
    }
    if(saved.receipt)return saved.receipt.trade;
    try{
      return (await sendReceipt(saved)).trade;
    }catch(error){
      if((error as {code?:string}).code==="revision_changed"){
        // A definitive CAS rejection did not share anything. Keep the rejected
        // command and re-sign only the same ciphertext at the current revision.
        // Lost replies never reach this path and always retry the original bytes.
        const current=await call<Trade>("trade",{id:trade.id});verifyDispute(current);
        const latest=details(current);
        if(current.state==="disputed"&&!latest.ruling&&latest.generation===d.generation&&latest.dispute?.command.command_id===d.dispute!.command.command_id){
          await writeCommand({...saved,id:`${slot}:${saved.signed.command.command_id}`,status:"rejected"},guard);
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
    const status=await call<WindowStatus|null>("trade",{id:trade.id,standing_actor:actor,standing_window:scope.proof.window});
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
      if((error as {code?:string}).code==="standing_changed")await owner.failClosure(trade.id,closing.payload);
      throw error;
    }
  }
  async function retryStanding(id:string,retained?:Trade){
    guard();
    const trade=retained?.id===id&&closedTrade(retained,tradeActor(keys,id))?retained:await call<Trade>("trade",{id});
    return claimStanding(trade);
  }
  return {review:async(trade?:Trade)=>{await reviewMember(trade);},start,action,sponsoredRenewal,observeMatch,followTrade,checkRenewal,recoverRecipient,recoverTakes,wakeTakeRecovery,chat,sendChat,resumeChat,evidence,retryStanding,writer:writerFor,reconcile,
    claim:claimStanding,
    close:()=>{closed=true;for(const waiter of matchWaiters.values())waiter.wake();matchWaiters.clear();pendingTakeRecovery.clear();for(const timer of delayedTakes.values())clearTimeout(timer);delayedTakes.clear();for(const delivery of chatDelivery.values())clearTimeout(delivery.timer);chatDelivery.clear();reviewing=undefined;for(const writer of writers.values())writer.close();writers.clear();}};
}
