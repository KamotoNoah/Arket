import type {Trade} from "../protocol";
import {escrowRenewalAt,fullySecuredMatch,hasPayoutPreparation,needsEscrowRenewal,needsRenewedPayout,readTradeDetails} from "./lifecycle";
import type {TradeDetails} from "./model";
import {closedTrade} from "./view";

type Role = Trade["maker_role"];

// Several revisions stay matched. A paired receipt lets the buyer check
// both locks for payout approval. It never substitutes for observation.
export function pairingStep(trade:Trade,d:TradeDetails){
  if(trade.state!=="matched")return;
  if(d.outcome==="pairing"&&d.pairingConsent)return "observe";
  if(!d.makerBondPaired&&d.outcome===undefined)return "pair";
  if(fullySecuredMatch(trade,d))return "approve";
}

// The seller executes an agreed payout. Early cancellation has independent
// return legs and must never be mistaken for the two-party agreement.
function sellerPayout(trade:Trade,d?:TradeDetails){
  return trade.state==="releasing" || trade.state==="refunding" && !!trade.details &&
    (d??readTradeDetails(trade)).outcome==="refund";
}

// After a lost reply the maker may unlock on a different screen. Only an
// already approved, exact Ark payout can resume here. Batch returns and
// timelocked expiry returns keep their own progress paths.
function makerWithdrawal(trade:Trade,d?:TradeDetails){
  if(trade.state!=="withdrawing"||trade.taker||!trade.details)return false;
  const terms=d??readTradeDetails(trade),command=terms.releaseConsent?.command;
  return terms.outcome==="withdrawal" && !terms.expiryReturn && !!terms.released &&
    command?.action==="withdraw" && command.actor===trade.maker;
}

export function syncOwner(trade:Trade,role:Role,payout=sellerPayout(trade),withdrawal=makerWithdrawal(trade)){
  return trade.state==="matched" || payout && role==="seller" || withdrawal && role===trade.maker_role ? "worker" : "room";
}

// An early return can finish one participant's trade while the other waits.
// The projection reports either return. Only the worker knows whose standing
// to update, and only a partial return needs a persona lookup.
export function retentionFor(trade:Trade,d:TradeDetails,actor?:(trade:Trade)=>string){
  const ended=trade.state!=="refunding" ? closedTrade(trade,undefined,d) :
    actor ? closedTrade(trade,actor(trade),d) :
    closedTrade(trade,trade.maker,d) || closedTrade(trade,trade.taker,d);
  const payout=hasPayoutPreparation(d);
  if(ended || payout || d.ruling)return {ended,payout,generation:d.generation};
}

// The projection can receive details before it knows the persona. Notify
// for either role, then select work with the worker's own keys. Scheduling
// never substitutes for fresh verification of membership, consent or locks.
export function followUpFor(trade:Trade,role?:Role){
  const d=trade.details?readTradeDetails(trade):undefined;
  const at=escrowRenewalAt(trade,d);
  const watch=at!==undefined && d ? {at,generation:d.generation} : undefined;
  const renew=needsEscrowRenewal(trade,d);
  const replace=needsRenewedPayout(trade,d);
  const payout=sellerPayout(trade,d);
  const withdrawal=makerWithdrawal(trade,d);
  let action:"sync"|"renew_escrow"|undefined;
  if(role && syncOwner(trade,role,payout,withdrawal)==="worker")action="sync";
  else if(role && (renew || replace && role==="buyer"))action="renew_escrow";

  // Let the coordinator record pairing before the taker checks the output.
  // A newer state or the funding cutoff always wins the race.
  const pairing=d&&pairingStep(trade,d);
  const retryAt=pairing==="observe" && role && role!==trade.maker_role && d?.fundingDeadline
    ? Math.min(Date.now()+2000,d.fundingDeadline*1000) : 0;

  // Keep one transition past active work to reconcile its last receipt
  // and remove obsolete timers. A buyer checks receipts during settlement.
  const track=trade.state==="matched" || payout || withdrawal || !!watch || renew || replace;
  const notify=track || trade.state==="adjudicating" || !!d && !!retentionFor(trade,d);
  return {action,watch,retryAt,track,notify,start:!!action || payout,pairing};
}
