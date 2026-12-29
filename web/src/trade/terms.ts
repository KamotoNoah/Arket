// Integer-only market terms, shared by review and execution verification.
import type {Trade} from "../protocol";
import type {TradeDetails} from "./model";
import type {OfferLimits} from "./offer-limits";
const MIN_FUNDING_WINDOW=7200;
const MAX_FUNDING_WINDOW=24*3600;
const FUNDING_WINDOW_STEP=1800;
export function validFundingWindow(value:number){
  return Number.isSafeInteger(value)&&value>=MIN_FUNDING_WINDOW&&value<=MAX_FUNDING_WINDOW&&value%FUNDING_WINDOW_STEP===0;
}
export type TradeEconomics = import("../api.gen").components["schemas"]["TradeEconomics"];

// An omitted schedule means the original signed market terms, including on
// restored trades. Only a new draft may use the coordinator's current policy.
export const DEFAULT_ECONOMICS: TradeEconomics = Object.freeze({
  minSats: 22_000, maxSats: 5_000_000,
  depositBps: 500, makerFeeBps: 50, takerFeeBps: 100,
  slashBps: 10_000, slashPlatformBps: 5_000,
});
const ceilBps = (value: bigint, bps: number) => (value * BigInt(bps) + 9999n) / 10000n;
export const depositSats = (principal: bigint, terms = DEFAULT_ECONOMICS) => ceilBps(principal, terms.depositBps);
export const makerFeeSats = (principal: bigint, terms = DEFAULT_ECONOMICS) => ceilBps(principal, terms.makerFeeBps);
export const takerFeeSats = (principal: bigint, terms = DEFAULT_ECONOMICS) => ceilBps(principal, terms.takerFeeBps);
export const penaltySats = (bond: bigint, terms = DEFAULT_ECONOMICS) => ceilBps(bond, terms.slashBps);
export const platformPenaltySats = (penalty: bigint, terms = DEFAULT_ECONOMICS) => penalty * BigInt(terms.slashPlatformBps) / 10000n;

// Each share and any returned change must remain spendable on its own.
function minimumPenalty(terms: TradeEconomics) {
  const smaller = BigInt(Math.min(terms.slashPlatformBps, 10000 - terms.slashPlatformBps));
  return (330n * 10000n + smaller - 1n) / smaller;
}
export function matchedPenalty(posted: bigint, chosen: bigint, maximum: bigint, terms = DEFAULT_ECONOMICS) {
  if (chosen === maximum) return penaltySats(posted, terms);
  const penalty = penaltySats(posted * chosen / maximum, terms);
  const minimum = minimumPenalty(terms);
  return penalty < minimum ? minimum : penalty > posted - 330n ? posted - 330n : penalty;
}

export function validEconomics(terms: TradeEconomics = DEFAULT_ECONOMICS): boolean {
  if (terms === DEFAULT_ECONOMICS) return true;
  if (!terms || typeof terms !== "object" || Array.isArray(terms) || Object.keys(terms).length !== Object.keys(DEFAULT_ECONOMICS).length) return false;
  const {minSats, maxSats, depositBps, makerFeeBps, takerFeeBps, slashBps, slashPlatformBps} = terms;
  const maxFee = Math.max(makerFeeBps, takerFeeBps);
  if (![minSats, maxSats, depositBps, makerFeeBps, takerFeeBps, slashBps, slashPlatformBps].every(Number.isSafeInteger) ||
      minSats < 990 || maxSats < minSats || maxSats > 1_000_000_000 ||
      makerFeeBps < 0 || takerFeeBps < 0 || maxFee >= depositBps || depositBps > 10000 ||
      slashBps <= 0 || slashBps > 10000 || slashPlatformBps <= 0 || slashPlatformBps >= 10000) return false;
  const principal = BigInt(minSats), bond = depositSats(principal, terms);
  const minimum = minimumPenalty(terms), penalty = penaltySats(bond, terms);
  return makerFeeSats(principal, terms) + takerFeeSats(principal, terms) >= 330n &&
    principal * BigInt(depositBps - maxFee) / 10000n >= 330n &&
    bond >= minimum + 330n && penalty >= minimum && (slashBps === 10000 || bond - penalty >= 330n);
}

export function tradeRange(terms = DEFAULT_ECONOMICS) {
  return `${terms.minSats.toLocaleString("en-US")}–${terms.maxSats.toLocaleString("en-US")} sats`;
}

export function settlementOutputs(principal:bigint,makerBond:bigint,takerBond:bigint,makerFee:bigint,takerFee:bigint,sellerMaker:boolean){
  const makerNet=makerBond-makerFee,takerNet=takerBond-takerFee;
  return [
    {amount:principal+(sellerMaker?takerNet:makerNet),owner:"buyer" as const},
    {amount:sellerMaker?makerNet:takerNet,owner:"seller" as const},
    {amount:makerFee+takerFee,owner:"coordinator" as const},
  ];
}

// Within the principal limits only the fixed maker bond can cap a repriced Take.
export function takeAmountIssue(principal:bigint,makerBond:bigint,sellerMaker:boolean,terms=DEFAULT_ECONOMICS){
  if(principal<BigInt(terms.minSats))return "belowMinimum";
  if(principal>BigInt(terms.maxSats))return "aboveMaximum";
  const makerFee=makerFeeSats(principal,terms);
  if(makerFee>makerBond)return "makerFee";
  const outputs=settlementOutputs(principal,makerBond,depositSats(principal,terms),makerFee,takerFeeSats(principal,terms),sellerMaker);
  if(outputs.some(output=>output.amount<330n))return "payoutDust";
}
export function saleReserveIssue(reserved:bigint,principal:bigint){
  const change=reserved-principal;
  if(change<0n)return "overLimit";
  if(change>0n&&change<330n)return "smallChange";
}
// The limit is the amount *in addition* to the maker deposit. A buyer can
// pair the deposit at any fill size without authorizing another wallet input.
export function automaticPairingLimit(trade:Trade,d:TradeDetails){
  if(trade.state!=="draft"||trade.taker||d.taker||d.locks.length||
    d.rollover||Object.keys(d.funding??{}).length||!d.directFunding||d.directFunding.autoPairSellerMaxSats)return;
  if(trade.maker_role==="buyer")return d.directFunding.autoPairBuyer?"0":undefined;
  if(trade.maker_role!=="seller"||
    d.directFunding.autoPairBuyer||trade.minimum_sats!==trade.principal_sats||trade.maximum_sats!==trade.principal_sats||
    d.minimumFiat!==trade.fiat_minor||trade.maximum_fiat_minor!==trade.fiat_minor)return;
  return publishedSaleLimit(trade);
}

// Maximum sats stays fixed even when the buyer accepts at a new rate.
export function publishedSaleLimit(trade:Trade){
  const amount=BigInt(trade.maximum_sats!),cap=amount+amount/10n;
  const max=BigInt((trade.economics??DEFAULT_ECONOMICS).maxSats);
  return String(cap<max?cap:max);
}

// At the maximum sale price, output 1 must still leave spendable change.
// A buyer's zero limit authorizes only the deposit.
export function spendableSaleSats(limitSats:string){
  return limitSats==="0"?0n:BigInt(limitSats)+330n;
}

// Only a selected approval creates a spendable sale output. Older offers
// can instead require an exact reserve as part of the signed draft.
export function publicationAmounts(trade:Trade,terms:TradeDetails,automaticLimit?:string){
  const deposit=contributionAmount(trade,"maker_bond");
  const spendable=automaticLimit===undefined?0n:spendableSaleSats(automaticLimit);
  const reserved=BigInt(terms.directFunding?.autoPairSellerMaxSats??0);
  return {deposit,spendable,reserved,required:deposit+spendable+reserved};
}

export type Shares = { buyerBps: number; sellerBps: number; arbiterBps: number };
export const lockRoles=["maker_bond","taker_bond"] as const;
export type LockRole=typeof lockRoles[number];
// Each party has one physical output. The award still assigns the three
// economic components independently, including per-component rounding.
export const contributionRoles=["principal","maker_bond","taker_bond"] as const;
export type ContributionRole=typeof contributionRoles[number];
type AllocationRow=Shares&{role:ContributionRole};
export type Allocation=AllocationRow[];
export const contributionOwner=(role:ContributionRole,maker:"buyer"|"seller")=>role==="principal"?"seller":role==="maker_bond"?maker:maker==="buyer"?"seller":"buyer";
export const contributionLabel=(role:ContributionRole,maker:"buyer"|"seller")=>role==="principal"?"Seller principal":contributionOwner(role,maker)==="buyer"?"Buyer deposit":"Seller deposit";
export const returnContributions=(maker:"buyer"|"seller"):Allocation=>contributionRoles.map(role=>({role,buyerBps:contributionOwner(role,maker)==="buyer"?10000:0,sellerBps:contributionOwner(role,maker)==="seller"?10000:0,arbiterBps:0}));
export function percentBps(value: string): number {
  if (!/^(?:0|[1-9][0-9]?|100)(?:\.[0-9]{1,2})?$/.test(value)) throw new Error("Enter a valid percentage with up to two decimal places.");
  const [whole, fraction = ""] = value.split(".");
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (result > 10000) throw new Error("This percentage is too high.");
  return result;
}
export const percentText = (bps: number) => `${Math.floor(bps / 100)}${bps % 100 ? `.${String(bps % 100).padStart(2, "0").replace(/0$/, "")}` : ""}`;
export function allocateContribution(total: bigint, allocation: Shares) {
  const shares = [allocation.buyerBps, allocation.sellerBps, allocation.arbiterBps];
  if (total <= 0n || shares.some(value => !Number.isSafeInteger(value) || value < 0 || value > 10000) || shares.reduce((sum, value) => sum + value, 0) !== 10000)
    throw new Error("Allocate the full amount between the buyer, seller and dispute fee.");
  const amounts = shares.map(value => total * BigInt(value) / 10000n);
  const order = shares.map((value, i) => ({ i, remainder: total * BigInt(value) % 10000n }))
    .sort((a, b) => a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1);
  const remaining = Number(total - amounts.reduce((sum, value) => sum + value, 0n));
  for (let i = 0; i < remaining; i++) amounts[order[i].i]++;

  return { buyer: amounts[0], seller: amounts[1], arbiter: amounts[2] };
}

type TradeAmounts=Pick<Trade,"principal_sats"|"maker_bond_sats"|"taker_bond_sats">;
export function contributionAmount(trade:TradeAmounts,role:ContributionRole){
 const sats=trade[`${role}_sats`];
 if(!/^[1-9]\d*$/.test(sats)||!Number.isSafeInteger(Number(sats)))throw new Error("Invalid locked contribution.");
 return BigInt(sats);
}

export function allocateContributions(trade:TradeAmounts,allocation:Allocation){
 if(!Array.isArray(allocation)||allocation.length!==3||contributionRoles.some(role=>allocation.filter(row=>row.role===role).length!==1))
  throw new Error("Include each principal and deposit exactly once.");
 const rows=contributionRoles.map(role=>{
  const value=contributionAmount(trade,role),row=allocation.find(row=>row.role===role)!;
  return {role,value,...allocateContribution(value,row)};
 });
 const totals=rows.reduce((sum,row)=>({buyer:sum.buyer+row.buyer,seller:sum.seller+row.seller,arbiter:sum.arbiter+row.arbiter}),{buyer:0n,seller:0n,arbiter:0n});
 if(Object.values(totals).some(value=>value>BigInt(Number.MAX_SAFE_INTEGER)))throw new Error("Invalid locked pool.");
 if(Object.values(totals).some(value=>value>0n&&value<330n))throw new Error("Each combined nonzero payout must be at least 330 sats. Adjust the percentages; no payout is silently dropped.");
 return {...totals,rows};
}


type DatedCoin = {value:number; expiresAt?:Date};

// The limiting expiry is the earliest expiry among the selected inputs.
export function escrowCoverage<T extends DatedCoin>(
  coins:readonly T[], amount:number, paymentSeconds:number, now:number, publicSeconds:number, limits:OfferLimits|undefined,
){
  const dated=coins.filter(coin=>coin.expiresAt && Number.isFinite(coin.expiresAt.getTime()))
    .sort((a,b)=>b.expiresAt!.getTime()-a.expiresAt!.getTime() || b.value-a.value);
  const requiredUntil=now+paymentSeconds*1000;
  let covered=0;
  for(const [index,coin] of dated.entries()){
    covered+=coin.value;
    if(covered<amount)continue;
    const expiry=coin.expiresAt!.getTime();
    const minutes=Math.floor((expiry-requiredUntil)/60000);
    return {
      expiresAt:expiry,
      coins:dated.slice(0,index+1),
      longestListing:limits&&minutes*60>=limits.minListing?Math.min(limits.maxListing,minutes*60):0,
      coversWindow:expiry>=requiredUntil+publicSeconds*1000,
    };
  }
  return {expiresAt:undefined,coins:[],longestListing:0,coversWindow:false};
}
