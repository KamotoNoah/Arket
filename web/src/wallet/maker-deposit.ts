import {TradeValidationError, type Receipt, type Trade} from "../protocol";
import {matchesPendingRecovery} from "./coordinator-recovery";
import {details,tradeCommandSlot, type SignedTradeCommand, type TradeDetails, type TradeMember} from "../trade/model";
import {pendingCommands} from "../trade/storage";
import {observeArkFinalization} from "./ark";
import {contributionLocks, type FinancialJournal, type SubmitRecord} from "./financial";
import {sameRecoveryValue} from "./recovery-store";
import {checkSharedSale} from "./sale-coin";
import type {SavedCommand} from "./trade-runtime";
import {FinancialPending,WalletRefusal} from "./types";

function belongsTo(member:TradeMember,submit:SubmitRecord){
  const approval=submit.funding;
  return approval?.snapshot.state==="draft"&&approval.member.id===member.id&&
    approval.member.actor===member.actor&&approval.member.generation===member.generation;
}

export function savedMakerDeposit(journal:FinancialJournal,member:TradeMember,review?:{autoPairLimitSats?:string;deferSale?:boolean}){
  for(const operation of journal.operations.values()){
    const submit=operation.stages.get("submit");
    if(operation.status==="refused"||submit?.stage!=="submit"||!belongsTo(member,submit))continue;
    // A background resume uses the original approval. A new review must agree.
    const saved=submit.funding!;
    if(review&&saved.offlinePairing?.limitSats!==review.autoPairLimitSats){
      const mode=saved.offlinePairing?"automatic":"manual";
      const step=saved.snapshot.maker_role==="buyer"?"pairing":"funding";
      throw new WalletRefusal(`Resume this deposit with ${mode} ${step}.`);
    }
    // A saved deposit-only transaction stays deposit-only after a top-up.
    // Never resume an extra output against a deposit-only review.
    if(review?.deferSale&&!saved.sharedSale&&!saved.deferSale)
      throw new WalletRefusal("The saved deposit and this review use different sale inputs. Check the original publication before continuing.");
    return operation;
  }
}

// Reservation, finalization and a restart after observation all use the same
// approval. A new notification is only possible against its exact reservation.
export function makerDeposit(member:TradeMember,id:string,submit:SubmitRecord){
  const approval=submit.funding;
  if(!approval?.standing||!belongsTo(member,submit)||approval.snapshot.id!==member.id||approval.snapshot.maker!==member.actor)
    throw new TradeValidationError("The saved deposit belongs to another offer.");
  const locks=contributionLocks(id,submit);
  const {snapshot,deferSale,sharedSale}=approval;
  const offlinePairing=details(snapshot).offlinePairing;
  const payload={generation:member.generation,operation:id,locks,standing:approval.standing,...(offlinePairing?{offlinePairing}:{})};
  function state(trade:Trade,d=details(trade)){
    if(trade.id!==member.id||d.generation!==member.generation||trade.maker!==member.actor||
       d.makerConsent.signature!==details(snapshot).makerConsent.signature)
      throw new TradeValidationError("The saved deposit no longer matches the approved offer.");
    if(d.locks.some(lock=>sameRecoveryValue(lock,locks[0])))return "published";
    const pending=d.funding?.[member.actor];
    if(trade.state==="draft"){
      if(pending?.operation===id&&sameRecoveryValue(pending.locks,locks)&&sameRecoveryValue(d.offlinePairing??null,offlinePairing??null))return "reserved";
      if(!pending&&trade.revision===snapshot.revision)return "draft";
    }
  }
  async function pendingCommand(action:"funding"|"publish",guard:()=>void){
    for await(const saved of pendingCommands<SavedCommand>({trade:member.id,actor:member.actor,action})){
      guard();
      const signed=saved.signed,approved=JSON.parse(signed.command.payload);
      if(approved.operation!==id&&!sameRecoveryValue(approved.locks,locks))continue;
      if(action==="funding"){
        // A grant includes a fresh command ID and signature. Reuse the signed
        // reservation verbatim instead of creating another command slot.
        const {offlineGrant,...reservation}=approved;
        const {command}=signed;
        if(!!offlineGrant===!!deferSale||!offlinePairing||!sameRecoveryValue(reservation,payload)||
          command.expected_revision!==snapshot.revision||saved.id!==tradeCommandSlot(command)||
          !matchesPendingRecovery(member,signed))
          throw new TradeValidationError("The saved reservation differs from the approved deposit.");
        if(sharedSale){
          const {parent,owner,value,joint}=checkSharedSale(snapshot,sharedSale);
          const {saleTxid,shared}=JSON.parse(offlineGrant.consent.command.payload);
          if(saleTxid!==parent.id||shared?.owner!==owner||shared.value!==value||shared.vout!==sharedSale.vout||shared.joint!==joint)
            throw new TradeValidationError("The saved reservation differs from the approved sale funds.");
        }
        return saved;
      }
      if(!sameRecoveryValue(approved.locks,locks)||(approved.generation??signed.recovery?.generation)!==member.generation||!sameRecoveryValue(approved.offlinePairing??null,offlinePairing??null)||
         approved.operation!==undefined&&approved.operation!==id)
        throw new TradeValidationError("The saved publication differs from the approved deposit.");
      return saved;
    }
  }
  return {submit,payload,state,pendingCommand};
}

// An archive receipt proves storage. Before retaining or using the command
// result, verify the trade and (for publication) the independent Ark observation.
export async function verifyDepositReceipt(signed:SignedTradeCommand,receipt:Receipt,
  journal:FinancialJournal|undefined,verifyTerms:(trade:Trade,d:TradeDetails)=>unknown,guard:()=>void){
  const {command,recovery}=signed,trade=receipt.trade;
  const {generation,operation,locks,offlinePairing,offlineGrant}=JSON.parse(command.payload);
  const reservation=command.action==="funding";
  // Saved notifications signed after observation used the lock as the
  // operation ID and bound the generation in their recovery envelope.
  const id=operation??(!reservation&&generation===undefined?locks?.[0]?.txid:undefined);
  const d=details(trade),pending=d.funding?.[command.actor];
  // Only a same-publication seller grant exposes a permit. A shared or
  // deferred approval cannot be reconstructed from the public deposit.
  const sale=trade.maker_role==="seller"&&offlinePairing?.joint&&offlineGrant&&!offlineGrant.salePublication;
  if(!sameRecoveryValue(d.offlinePairing??null,offlinePairing??null)||receipt.command_id!==command.command_id||trade.id!==command.trade_id||trade.maker!==command.actor||
     reservation&&trade.maker_role==="buyer"&&offlinePairing&&(!d.buyerPermit||!offlineGrant||d.buyerPermit!==JSON.parse(offlineGrant.consent.command.payload).permit)||
     reservation&&(sale?!d.salePermit||d.salePermit!==JSON.parse(offlineGrant.consent.command.payload).permit:d.salePermit!==undefined)||
     trade.revision!==String(BigInt(command.expected_revision)+1n)||d.generation!==(generation??recovery?.generation)||
     recovery&&recovery.generation!==d.generation||!id||!Array.isArray(locks)||locks.length!==1||
     locks[0]?.role!=="maker_bond"||locks[0].txid!==id||
     !(reservation?trade.state==="draft"&&pending&&pending.operation===id&&sameRecoveryValue(pending.locks,locks)
       :(trade.state==="listed"||trade.state==="paused")&&sameRecoveryValue(d.locks,locks)))
    throw new TradeValidationError("The offer receipt differs from the approved deposit.");
  verifyTerms(trade,d);
  if(!reservation&&(!journal||journal.operations.get(id)?.status!=="observed"&&
     !await journal.observe(id,observeArkFinalization,guard)))
    throw new FinancialPending("Waiting to verify the saved deposit.");
  guard();
}
