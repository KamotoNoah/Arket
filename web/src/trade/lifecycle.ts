import type {Trade} from "../protocol";
import type {TradeDetails} from "./model";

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

export function hasBothEscrowLocks(d:Pick<TradeDetails,"locks">){
  return d.locks.length===2&&d.locks[0].role==="maker_bond"&&d.locks[1].role==="taker_bond";
}

// This is the recorded funding state, not proof that the outputs are live or
// that the buyer has authorized the payout. The worker still observes them.
export function fullySecuredMatch(trade:Pick<Trade,"state">,d:Pick<TradeDetails,"makerBondPaired"|"locks"|"outcome"|"funding">){
  return trade.state==="matched"&&!!d.makerBondPaired&&hasBothEscrowLocks(d)&&d.outcome===undefined&&!Object.keys(d.funding??{}).length;
}
