import {activeSignerAfter} from "../deployment";
import type {Trade} from "../protocol";
import type {LockedOutput,TradeDetails} from "./model";
import {validFundingWindow} from "./terms";

export function hasPayoutPreparation(d:TradeDetails):boolean {
  return !!d.preparation || Object.values(d.earlyCancellation?.returns ?? {}).some(leg => !!leg.preparation);
}

export function readTradeDetails(trade:Trade):TradeDetails {
  const details=trade.details;
  if(!details)throw new Error("Financial trade terms are missing.");
  return JSON.parse(details);
}

type Members = Pick<Trade,"maker"|"taker"|"maker_role">;
export function participantRole(trade:Members,actor?:string){
  if(!actor)return undefined;
  return trade.maker===actor?trade.maker_role:trade.taker===actor?(trade.maker_role==="buyer"?"seller":"buyer"):undefined;
}

export function sellerFunded(trade:Pick<Trade,"maker_role">,d:Pick<TradeDetails,"makerBondPaired"|"locks">){
  return trade.maker_role==="seller"?!!d.makerBondPaired&&d.locks.some(l=>l.role==="maker_bond"):
    d.locks.some(l=>l.role==="taker_bond");
}

// Renewal can replace both outpoints without changing the trade generation.
export function sellerBacking(trade:Trade,d:TradeDetails){
  const lock=d.locks.find(l=>l.role===(trade.maker_role==="seller"?"maker_bond":"taker_bond"));
  if(lock&&sellerFunded(trade,d))
    return {lock,key:[d.generation,lock.txid,lock.vout,lock.script,lock.value,lock.signer].join(":")};
}
export function paymentConflict(trade:Trade,d:TradeDetails,conflicts?:Record<string,string>){
  if(trade.state==="funded"&&conflicts?.[trade.id]&&conflicts[trade.id]===sellerBacking(trade,d)?.key)
    return "Don’t pay. A confirmed Bitcoin transaction conflicts with the seller’s escrow. If you already paid, report it here.";
}

export function hasBothEscrowLocks(d:Pick<TradeDetails,"locks">){
  return d.locks.length===2&&d.locks[0].role==="maker_bond"&&d.locks[1].role==="taker_bond";
}

// During a match the seller can still cancel alone. Only a held message
// bound to this generation can be saved before the payment window opens.
export function sellerChatRestriction(trade:Trade,d:TradeDetails,now=Date.now()){
  const state=trade.state==="cancelling"?d.cancellationState:trade.state;
  if(state==="funded"||state==="payment_sent")return;
  if(trade.state==="matched"&&d.taker&&d.generation&&d.fundingDeadline&&now<d.fundingDeadline*1000&&
    !d.earlyCancellation&&!d.cancellation&&!d.dispute&&(!d.outcome||d.outcome==="pairing"))return;
  return "Trade chat is closed.";
}

// This is the recorded funding state, not proof that the outputs are live or
// that the buyer has authorized the payout. The worker still observes them.
export function fullySecuredMatch(trade:Pick<Trade,"state">,d:Pick<TradeDetails,"makerBondPaired"|"locks"|"outcome"|"funding">){
  return trade.state==="matched"&&!!d.makerBondPaired&&hasBothEscrowLocks(d)&&d.outcome===undefined&&!Object.keys(d.funding??{}).length;
}

function earlyCancellationOpen(trade:Trade,d:TradeDetails){
  return trade.state==="matched"&&!!d.taker&&!d.outcome&&!d.payout&&!d.released&&!d.earlyCancellation&&
    !d.paymentReadyAt&&!d.deadline&&!d.timingProof&&!Object.keys(d.funding??{}).length&&hasBothEscrowLocks(d)&&!jointPaymentReady(d);
}

export function canCancelEarly(trade:Trade,actor:string,d=readTradeDetails(trade)){
  return !!participantRole(trade,actor)&&earlyCancellationOpen(trade,d);
}

// The publication script fixes the latest possible maker timeout before a match.
export function makerBondMaturity({latestMatchAt,directFunding}:Pick<TradeDetails,"latestMatchAt"|"directFunding">){
  if(directFunding&&validFundingWindow(directFunding.fundingWindow)&&Number.isSafeInteger(latestMatchAt)&&
     latestMatchAt>=500000000&&latestMatchAt<=0xffffffff-directFunding.fundingWindow)
    return latestMatchAt+directFunding.fundingWindow;
}

// This is a projection of the signed match. A joint-capable listing can
// still be taken with separate transactions. verifyTradeConsent checks both
// parties' signatures, the operation, clock and renewal before wallet use.
export function jointPaymentReady(d:TradeDetails){
  if(d.directFunding?.readyOnJoint!==true||d.offlinePairing?.joint!==true||!d.makerBondPaired||
    d.takerConsent?.command?.action!=="match")return false;
  return !!JSON.parse(d.takerConsent.command.payload).take?.joint;
}

// Only a legacy or separate offline pairing has an approval timeout.
export function offlineBuyerPaired(trade:Trade,d:TradeDetails){
  return trade.maker_role==="buyer"&&!!d.makerBondPaired&&d.offlinePairing?.limitSats==="0"&&!!d.offlinePairing.operation&&!jointPaymentReady(d);
}

// An outstanding funding attempt must resolve before either side acts on the clock.
export function makerFundingDeadline(trade:Trade,d:TradeDetails){
  if((!d.makerBondPaired||offlineBuyerPaired(trade,d))&&makerBondMaturity(d)&&d.takerConsent&&d.matchedAt&&d.fundingDeadline&&
     d.fundingDeadline===d.matchedAt+d.directFunding.fundingWindow&&earlyCancellationOpen(trade,d))
    return d.fundingDeadline;
}

export function disputeWindowOpen(d:Pick<TradeDetails,"fundingDeadline">,now:number){
  return !!d.fundingDeadline&&d.fundingDeadline>0&&now>=d.fundingDeadline*1000;
}
// Local eligibility over recorded terms. The existing action verification and
// the locked coordinator transition still authenticate the signed match.
export function canCloseMakerTimeout(trade:Trade,actor:string,now:number,d=readTradeDetails(trade)){
  const deadline=makerFundingDeadline(trade,d);
  return !!actor&&actor===trade.taker&&deadline!==undefined&&now>=deadline*1000;
}

// Both records contain only scalar JSON fields. The signature covers the
// original command bytes, while stored JSON objects can reorder their keys.
export function sameSignedFields(left:unknown,right:unknown):boolean{
  if(left===right)return true;
  if(!left||!right||typeof left!=="object"||typeof right!=="object"||Array.isArray(left)||Array.isArray(right))return false;
  const keys=Object.keys(left);
  return keys.length===Object.keys(right).length&&keys.every(key=>
    Object.hasOwn(right,key)&&Reflect.get(left,key)===Reflect.get(right,key));
}

// A refreshed read can correct a same-revision snapshot. Ignore only display
// metadata and recovery locators when comparing a selection or review.
function reviewTerms(trade:Trade){
  return {...trade,event_at:undefined,event_seq:undefined,listing_display:undefined,recipient_recovery:undefined,economics:undefined};
}
export function sameReviewTerms(before:Trade,after:Trade){
  return sameSignedFields(before.economics,after.economics)&&sameSignedFields(reviewTerms(before),reviewTerms(after));
}

const lockFields=["role","txid","vout","value","script"] as const;
export function completeLock(lock:LockedOutput){
  if(!lock||!lockFields.every(field=>Object.hasOwn(lock,field)))return false;
  const rotated=Object.hasOwn(lock,"signer");
  return Object.keys(lock).length===lockFields.length+Number(rotated)&&(!rotated||typeof lock.signer==="string"&&/^[0-9a-f]{64}$/.test(lock.signer));
}
export function sameEscrowLocks(candidate: unknown, locks: readonly LockedOutput[]): boolean {
  return Array.isArray(candidate) && Array.isArray(locks) && candidate.length === locks.length &&
    locks.every((lock, index) => completeLock(lock) && sameSignedFields(lock,candidate[index]));
}

// The original addresses stay bound to the offer's provider key. Each pair
// of replacement coins independently identifies its current spending key.
export function escrowSigner(d:Pick<TradeDetails,"operator"|"locks">){
  return d.locks?.[0]?.signer??d.operator;
}
export function rotationTarget(d:TradeDetails){
  return d.makerBondPaired&&d.locks?.length===2?activeSignerAfter(escrowSigner(d)):undefined;
}
// Refresh only an authorization for these coins. A superseded paid
// attempt must be reconciled before any new wallet input is reserved.
export function needsFreshApproval(d:TradeDetails){
  const target=rotationTarget(d),signed=d.renewal??d.dispute??d.readinessRenewal;
  if(!signed?.command?.payload)return false;
  const prior=JSON.parse(signed.command.payload);
  if(!sameEscrowLocks(prior.locks,d.locks))return !!target;
  const {queue,feeSats,nextSigner}=prior.refresh??{};
  // The coordinator stops starting new batches ten minutes before expiry.
  // Leave five minutes for skew between the wallet and provider clocks.
  return Number.isSafeInteger(queue?.expiresAt)&&queue.expiresAt<=Math.floor(Date.now()/1000)+300||
    !!target&&!feeSats&&nextSigner!==target;
}

export function currentEscrowRenewal(d: TradeDetails): boolean {
  if (!d.renewal) return false;
  const {locks} = JSON.parse(d.renewal.command.payload);
  return sameEscrowLocks(locks, d.locks);
}
export function quietPaymentEscrow(trade:Trade,d:TradeDetails){
  return !!d.paymentReadyAt&&!!d.readinessRenewal&&!d.outcome&&!d.dispute&&["funded","payment_sent","cancelling"].includes(trade.state);
}

export function needsEscrowRenewal(trade:Trade,parsed?:TradeDetails):boolean{
  if(!trade.details||!["disputed","funded","payment_sent","cancelling"].includes(trade.state))return false;
  const d=parsed??readTradeDetails(trade);
  const quiet=quietPaymentEscrow(trade,d),disputed=trade.state==="disputed"&&!!d.dispute&&!d.executor;
  if(!quiet&&!disputed)return false;
  if(needsFreshApproval(d))return quiet||!d.ruling;
  if(rotationTarget(d)||currentEscrowRenewal(d))return false;
  return quiet?!!d.readinessProof:!!d.refreshProof;
}
// Only the buyer can supply the exact payout. A joint match already has
// the taker's free renewal. A report made before the buyer reconnects
// still needs an initial payout unless escrow has actually been renewed.
export function needsRenewedPayout(trade:Trade,parsed?:TradeDetails){
  if(!trade.details||trade.state!=="funded"&&trade.state!=="payment_sent")return false;
  const d=parsed??readTradeDetails(trade);
  if(d.payout||!quietPaymentEscrow(trade,d)||rotationTarget(d)||needsFreshApproval(d))return false;
  if(d.readinessProof)return trade.state==="funded"&&!d.paymentReport&&currentEscrowRenewal(d);
  return jointPaymentReady(d)&&d.readinessRenewal?.command?.action==="renew_escrow"&&d.paymentReadyAt===d.matchedAt&&
    (trade.state==="payment_sent" ? !!d.paymentReport : !d.paymentReport);
}
export const ESCROW_RENEWAL_WINDOW_MS=48*60*60*1000;
// A deadline is a reminder to fetch the trade, never permission to sign.
export function escrowRenewalAt(trade:Trade,parsed?:TradeDetails){
  if(!trade.details||!["disputed","funded","payment_sent","cancelling"].includes(trade.state))return;
  const d=parsed??readTradeDetails(trade);
  if(d.executor||d.bitcoin||d.preparation||d.released||d.locks?.length!==2)return;
  if(quietPaymentEscrow(trade,d)||trade.state==="disputed"&&d.dispute){
    if(rotationTarget(d)||needsFreshApproval(d))return 0;
    if(d.escrowExpiresAt&&Number.isSafeInteger(d.escrowExpiresAt)&&d.escrowExpiresAt>0)
      return d.escrowExpiresAt*1000-ESCROW_RENEWAL_WINDOW_MS;
  }
}
