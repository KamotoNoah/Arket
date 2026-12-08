// Integer-only market terms, shared by review and execution verification.
export const MIN_PUBLIC_DURATION=3*3600;
export const MIN_WINDOW=4*3600;
export const MIN_FUNDING_WINDOW=7200;
export const DEFAULT_FUNDING_WINDOW=10800;
export const MAX_FUNDING_WINDOW=28800;
export const FUNDING_WINDOW_STEP=3600;
export function validFundingWindow(value:number){
  return value===9000||Number.isSafeInteger(value)&&value>=MIN_FUNDING_WINDOW&&value<=MAX_FUNDING_WINDOW&&value%FUNDING_WINDOW_STEP===0;
}
export const depositSats = (principal: bigint) => (principal + 19n) / 20n;
// The smallest accepted trade (the server's MinPrincipal): 22,000 sats keeps the
// coordinator's 0.5% + 1% fee output at or above the 330-sat dust limit.
export const MIN_PRINCIPAL=22000n;
export const MAX_PRINCIPAL=5000000n;
export const makerFeeSats=(principal:bigint)=>(principal+199n)/200n;
export const takerFeeSats=(principal:bigint)=>(principal+99n)/100n;

export function settlementOutputs(principal:bigint,makerBond:bigint,takerBond:bigint,makerFee:bigint,takerFee:bigint,sellerMaker:boolean){
  const makerNet=makerBond-makerFee,takerNet=takerBond-takerFee;
  return [
    {amount:principal+(sellerMaker?takerNet:makerNet),owner:"buyer" as const},
    {amount:sellerMaker?makerNet:takerNet,owner:"seller" as const},
    {amount:makerFee+takerFee,owner:"coordinator" as const},
  ];
}

// Within the principal limits only the fixed maker bond can cap a repriced Take.
export function takeAmountIssue(principal:bigint,makerBond:bigint,sellerMaker:boolean){
  if(principal<MIN_PRINCIPAL)return "belowMinimum";
  if(principal>MAX_PRINCIPAL)return "aboveMaximum";
  const makerFee=makerFeeSats(principal);
  if(makerFee>makerBond)return "makerFee";
  const outputs=settlementOutputs(principal,makerBond,depositSats(principal),makerFee,takerFeeSats(principal),sellerMaker);
  if(outputs.some(output=>output.amount<330n))return "payoutDust";
}
export type Shares = { buyerBps: number; sellerBps: number; arbiterBps: number };
export const contributionRoles=["principal","maker_bond","taker_bond"] as const;
export type ContributionRole=typeof contributionRoles[number];
export type AllocationRow=Shares&{role:ContributionRole};
export type Allocation=AllocationRow[];
export const contributionOwner=(role:ContributionRole,maker:"buyer"|"seller")=>role==="principal"?"seller":role==="maker_bond"?maker:maker==="buyer"?"seller":"buyer";
export const contributionLabel=(role:ContributionRole,maker:"buyer"|"seller")=>role==="principal"?"Seller principal":contributionOwner(role,maker)==="buyer"?"Buyer deposit":"Seller deposit";
export const returnContributions=(maker:"buyer"|"seller"):Allocation=>contributionRoles.map(role=>({role,buyerBps:contributionOwner(role,maker)==="buyer"?10000:0,sellerBps:contributionOwner(role,maker)==="seller"?10000:0,arbiterBps:0}));
export function percentBps(value: string): number {
  if (!/^(?:0|[1-9][0-9]?|100)(?:\.[0-9]{1,2})?$/.test(value)) throw new Error("Enter a percentage from 0 to 100, with up to two decimal places.");
  const [whole, fraction = ""] = value.split(".");
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (result > 10000) throw new Error("A percentage cannot exceed 100%.");
  return result;
}
export const percentText = (bps: number) => `${Math.floor(bps / 100)}${bps % 100 ? `.${String(bps % 100).padStart(2, "0").replace(/0$/, "")}` : ""}`;
export function allocateContribution(total: bigint, allocation: Shares) {
  const shares = [allocation.buyerBps, allocation.sellerBps, allocation.arbiterBps];
  if (total <= 0n || shares.some(value => !Number.isSafeInteger(value) || value < 0 || value > 10000) || shares.reduce((sum, value) => sum + value, 0) !== 10000)
    throw new Error("Buyer, seller and platform dispute fee must total 100%.");
  const amounts = shares.map(value => total * BigInt(value) / 10000n);
  const order = shares.map((value, i) => ({ i, remainder: total * BigInt(value) % 10000n }))
    .sort((a, b) => a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1);
  const remaining = Number(total - amounts.reduce((sum, value) => sum + value, 0n));
  for (let i = 0; i < remaining; i++) amounts[order[i].i]++;

  return { buyer: amounts[0], seller: amounts[1], arbiter: amounts[2] };
}

export function allocateContributions(locks:readonly {role:string;value:number}[],allocation:Allocation){
 if(!Array.isArray(allocation)||locks.length!==3||allocation.length!==3||contributionRoles.some(role=>locks.filter(lock=>lock.role===role).length!==1||allocation.filter(row=>row.role===role).length!==1))
  throw new Error("Include each principal and deposit exactly once.");
 const rows=contributionRoles.map(role=>{
  const lock=locks.find(lock=>lock.role===role)!,row=allocation.find(row=>row.role===role)!;
  if(!Number.isSafeInteger(lock.value)||lock.value<=0)throw new Error("Invalid locked contribution.");
  return {role,value:BigInt(lock.value),...allocateContribution(BigInt(lock.value),row)};
 });
 const totals=rows.reduce((sum,row)=>({buyer:sum.buyer+row.buyer,seller:sum.seller+row.seller,arbiter:sum.arbiter+row.arbiter}),{buyer:0n,seller:0n,arbiter:0n});
 if(Object.values(totals).some(value=>value>BigInt(Number.MAX_SAFE_INTEGER)))throw new Error("Invalid locked pool.");
 if(Object.values(totals).some(value=>value>0n&&value<330n))throw new Error("Each combined nonzero payout must be at least 330 sats. Adjust the percentages; no payout is silently dropped.");
 return {...totals,rows};
}


type DatedCoin = {value:number; expiresAt?:Date};

// The limiting expiry is the earliest expiry among the selected inputs.
export function escrowCoverage<T extends DatedCoin>(
  coins:readonly T[], amount:number, paymentSeconds:number, now:number, publicSeconds=0,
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
      longestListing:minutes*60>=MIN_PUBLIC_DURATION?Math.min(86400,minutes*60):0,
      coversWindow:expiry>=requiredUntil+publicSeconds*1000,
    };
  }
  return {expiresAt:undefined,coins:[],longestListing:0,coversWindow:false};
}
