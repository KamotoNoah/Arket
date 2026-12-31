import type {Trade} from "../protocol";
import type {TradeDetails} from "./model";
import type {fundingReviewState} from "./signing";
import {canCancelEarly,canCloseMakerTimeout,disputeWindowOpen,fullySecuredMatch,jointPaymentReady,offlineBuyerPaired,participantRole,rotationTarget,sellerChatRestriction} from "./lifecycle";
import {chatDeadline} from "./payment-timing";
import {saleReserveIssue} from "./terms";
import {closedTrade} from "./view";

type Funding = ReturnType<typeof fundingReviewState>;
type ChatAccess = "write"|"locked"|"expired"|"frozen";
type PrimaryAction = {action:"paid"|"release"|"retract"|"refund";disabled:boolean};

function saleFundingReason(trade:Trade,d:TradeDetails){
  const principal=BigInt(trade.principal_sats);
  // The accepted price can prove a limit was exceeded. A missing pairing
  // alone cannot tell us whether the seller spent the sale output.
  if(d.offlinePairing)return principal>BigInt(d.offlinePairing.limitSats)
    ?"The amount exceeds your automatic limit.":"The sale is still unfunded.";
  const reserve=d.directFunding?.autoPairSellerMaxSats;
  if(!reserve)return;
  switch(saleReserveIssue(BigInt(reserve),principal)){
    case "overLimit":return "The new quote exceeds the amount set aside.";
    case "smallChange":return "The new quote would leave less than 330 sats in change.";
    default:return "Your unlocked wallet will try to fund this sale.";
  }
}

// Project one trader's choices at one instant. These are display decisions.
// The worker and coordinator independently verify every command.
export function tradeGuidance(trade:Trade,actor:string,d:TradeDetails,now:number,funding:Funding){
  const role=participantRole(trade,actor);
  const closed=closedTrade(trade,actor,d);
  const participant=!!role&&!closed;
  const {fundingWindowClosed,waitingForMakerPairing,offer:{pendingFunding}}=funding;
  const matched=participant&&trade.state==="matched"&&!!d.taker;
  const timedOut=matched&&!!trade.taker&&canCloseMakerTimeout(trade,trade.taker,now,d);
  const closure=timedOut&&actor===trade.taker;
  const cancelEarly=!timedOut&&canCancelEarly(trade,actor,d);
  const approvingPayment=matched&&fullySecuredMatch(trade,d);
  const autoSecuring=matched&&waitingForMakerPairing&&!pendingFunding&&!fundingWindowClosed&&
    trade.maker_role==="buyer"&&!!d.directFunding?.autoPairBuyer&&
    (actor===trade.taker||d.locks.some(lock=>lock.role==="taker_bond"));
  const rotating=!!rotationTarget(d);
  const paying=trade.state==="funded"||trade.state==="payment_sent";
  // Elapsed time proves neither payment nor nonpayment. Reporting a payment
  // already made and releasing after receipt remain available.
  const paymentEnded=paying&&Number.isSafeInteger(d.deadline)&&d.deadline!>0&&now>=d.deadline!*1000;

  // Both clocks start at payment readiness but can expire in either order.
  // A frozen transcript is readable only until the trader submits a statement.
  const chatClosesAt=chatDeadline(d);
  const frozen=trade.state==="disputed"||trade.state==="adjudicating";
  const readable=participant&&(matched||paying||trade.state==="cancelling"||frozen)&&!d.evidence?.[actor]&&!d.ruling;
  const chatRestriction=readable&&!frozen&&role==="seller"?sellerChatRestriction(trade,d):undefined;
  const chat:ChatAccess|undefined=!readable?undefined:
    frozen?"frozen":
    chatRestriction?"locked":
    chatClosesAt&&now>=chatClosesAt*1000?"expired":"write";

  const missingReport=trade.state==="payment_sent"&&!d.paymentReport;
  const awaitingPayout=paying&&!d.payout&&!d.readinessProof&&jointPaymentReady(d);
  const cancellationRequester=d.cancellation?.command.actor===actor;
  // The room keeps a temporarily unavailable action visible. The CLI only
  // lists actions that can be taken now.
  function primaryAction():PrimaryAction|undefined{
    if(!participant)return;
    if(trade.state==="funded"&&role==="buyer"&&d.paymentReadyAt)
      return {action:"paid",disabled:false};
    if(trade.state==="payment_sent"&&role==="seller"&&!missingReport&&!awaitingPayout)
      return {action:"release",disabled:rotating};
    if(trade.state==="cancelling")
      return cancellationRequester?{action:"retract",disabled:false}:{action:"refund",disabled:rotating};
  }
  const primary=primaryAction();
  const paired=!!d.makerBondPaired&&d.locks.length===2;
  const canCancel=participant&&paying&&d.locks.length===2&&!d.outcome&&!rotating&&!pendingFunding;
  const dispute=participant&&(matched&&!offlineBuyerPaired(trade,d)||paying||trade.state==="cancelling")&&paired&&!d.outcome
    ? !disputeWindowOpen(d,now)?"waiting":pendingFunding?"pending":"open" : undefined;
  const caseOpen=participant&&!!d.dispute&&trade.state==="disputed"&&!d.ruling&&!d.priorRuling;
  const statementExpired=!d.statementDeadline||now>=d.statementDeadline*1000;

  function nextStep(){
    if(!participant)return;
    if(matched){
      if(pendingFunding)return fundingWindowClosed?"check-overdue-funding":"check-funding";
      if(closure)return "recover";
      if(timedOut)return "funding-ended";
      if(d.outcome==="pairing"||approvingPayment||autoSecuring)return "securing";
      if(fundingWindowClosed&&!d.makerBondPaired)return "funding-ended";
      if(funding.action==="lock")return "lock";
      if(waitingForMakerPairing)return actor===trade.taker?"wait-maker":"secure";
      return "funding";
    }
    if(primary?.action==="retract")return "await-cancellation";
    if(primary?.action==="refund")return primary.disabled?"updating-refund":"review-cancellation";
    if(trade.state==="payment_sent"){
      if(missingReport)return "missing-report";
      if(rotating)return "updating-release";
      if(awaitingPayout)return "await-release-approval";
      if(paymentEnded)return "report-stands";
      return primary?"check-receipt":"wait-release";
    }
    if(trade.state==="funded"&&d.paymentReadyAt){
      if(paymentEnded)return "payment-ended";
      if(rotating)return "updating-payment";
      if(role==="buyer")return awaitingPayout||!d.payout&&d.readinessProof?"await-payout":"review-payment";
      return chat==="write"?"share-instructions":"wait-report";
    }
  }

  const next=nextStep();
  return {role,closed,matched,chat,chatRestriction,chatClosesAt,rotating,approvingPayment,primary,next,
    lockReason:next==="lock"?saleFundingReason(trade,d):undefined,
    paymentEnded,cancellationRequester,canCancel,cancelEarly,closure,timedOut,dispute,
    caseOpen,statementExpired,canSubmitStatement:caseOpen&&!d.evidence?.[actor]&&!statementExpired};
}
