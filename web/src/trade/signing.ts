import {closedTrade,estimatedTrade} from "./view";
import type {Trade} from "../protocol";
import type {SigningDiagram,SigningPerson,SigningParty} from "../ui/SigningFlow";
import {contributionTotal,details,earlyReturnAmounts,fundingContributions,payoutAmounts,roleOf,settlementPlan,type Participant,type RulingApprovers} from "./model";
import {contributionLabel,contributionOwner,type Allocation} from "./terms";

export type SigningAction="publish"|"match"|"lock"|"release"|"withdraw"|"cancel_early"|"return_cancelled"|"cancel"|"refund"|"dispute"|"accept_ruling"|"ruling"|"bitcoin_ruling";
type TraderReviewAction=Exclude<SigningAction,"ruling"|"bitcoin_ruling">|"paid";
type MatchChoice={appearance:string;method:string};
type ReviewAction={action:"match";choice:MatchChoice}|{action:Exclude<TraderReviewAction,"match">};

export function captureTradeReview(trade:Trade, actor:string, session:string|undefined, requested:ReviewAction,closure?:ReturnType<typeof settlementPlan>){
 const terms=details(trade);
 const funding=requested.action==="publish"||requested.action==="lock"||requested.action==="match";
 return {
  ...requested,trade:{...trade},actor,session,terms,funding,
  amount:funding?contributionTotal(fundingContributions(trade,actor,terms,requested.action==="match")):0n,
  fee:BigInt(actor===trade.maker?trade.maker_fee_sats:trade.taker_fee_sats),
  estimatedFee:requested.action!=="match"&&estimatedTrade(trade),
  earlyReturn:requested.action==="cancel_early"||requested.action==="return_cancelled"
   ?earlyReturnAmounts(closure??settlementPlan(trade,{outcome:"early_refund",actor,parsed:terms})):undefined,
  lockedDeposit:BigInt(terms.locks.find(lock=>lock.role===(actor===trade.maker?"maker_bond":"taker_bond"))?.value??0),
 };
}

export type TradeReview=ReturnType<typeof captureTradeReview>;

export function tradeReviewIsCurrent(review:TradeReview, trade:Trade,actor:string,session:string|undefined){
 return review.trade.id===trade.id&&review.trade.revision===trade.revision
  &&review.actor===actor&&review.session===session&&(review.action!=="release"||!closedTrade(trade))
  &&(review.action!=="match"||(review.terms.contractDescription===details(trade).contractDescription&&
    review.terms.makerConsent?.signature===details(trade).makerConsent?.signature));
}

const platform={label:"Platform",platform:true} as const;
const face=(label:string,person?:Pick<Participant,"actor"|"appearance">):SigningPerson=>({label,...(person?{publicKey:person.actor,appearance:person.appearance}:{})});

// One display projection of the existing terms. Amounts come from the same
// funding/allocation/payout functions as execution; no signing or selection.
export function tradeSigningDiagram(trade:Trade,action:SigningAction,actor:string,options:{appearance?:string;allocation?:Allocation;approvers?:RulingApprovers;saved?:boolean}={}):SigningDiagram{
 const d=details(trade),taking=action==="match";
 const role=taking?(trade.maker_role==="buyer"?"seller":"buyer"):roleOf(trade,actor);
 const taker=taking?{actor,appearance:options.appearance}:d.taker;
 const person=(owner:"buyer"|"seller")=>face(`${owner==="buyer"?"Buyer":"Seller"}${role===owner?" · You":""}`,trade.maker_role===owner?d.maker:taker);
 const own=role?person(role):actor===d.arbiter?platform:face("You");
 const pairedApproval={parties:[person("buyer"),person("seller"),platform],
  help:"Buyer + seller, buyer + Arket, or seller + Arket can approve a spend. The Ark provider also co-signs online spends."};
 const input=(lock:typeof d.locks[number])=>{
  const owner=contributionOwner(lock.role,trade.maker_role);
  const label=owner===role?(lock.role==="principal"?"Your sale Bitcoin":"Your deposit"):contributionLabel(lock.role,trade.maker_role);
  return {label,amount:String(lock.value),outpoint:`${lock.txid}:${lock.vout}`,person:person(owner)};
 };
 if(["publish","match","lock"].includes(action)){
  const rows=fundingContributions(trade,actor,d,taking),total=contributionTotal(rows);
  return {inputs:[{label:"Your wallet VTXOs",person:own,detail:"Selected after approval"}],
   outputs:rows.map(({role,amount})=>{
    const publicationDeposit=role==="maker_bond"&&!d.makerBondPaired;
    return {label:publicationDeposit?"Locked deposit":role==="principal"?"Your sale Bitcoin":"Your deposit",amount:String(amount),
     spendApproval:publicationDeposit?{parties:[own,platform],help:"You and Arket approve the normal spend. After the bond timelock, Arket and the Ark provider can settle a maker no-show claim without your wallet. The taker and platform split the matched deposit. Any excess returns to you."}:pairedApproval};
   }),
   signers:[{...own,signs:"Fund your contribution",when:"now"}],effect:`Lock ${total.toLocaleString()} sats`};
 }
 const statement=action==="dispute",request=action==="cancel";
 if(statement)return {inputs:d.locks.map(input),
  outputs:[{label:"Same escrow VTXOs",detail:"Funds stay locked"}],signers:[{...own,signs:"Dispute request and zero-fee renewal authorization",when:"now"},
    {...platform,signs:"Escrow renewal if needed",when:"later"}],effect:"Open a dispute · funds stay locked",transactionLabel:"Request",
  note:"A renewal keeps the same three escrow amounts and approval rules."};
 const plan=action==="withdraw"?settlementPlan(trade,{outcome:"withdrawal",parsed:d})
  :action==="cancel"||action==="refund"?settlementPlan(trade,{outcome:"refund",parsed:d})
  :action==="cancel_early"||action==="return_cancelled"?settlementPlan(trade,{outcome:"early_refund",actor,parsed:d})
  :action==="ruling"?settlementPlan(trade,{outcome:"dispute",allocation:options.allocation,parsed:d})
  :settlementPlan(trade,{parsed:d});
 const terms=plan.details,amounts=payoutAmounts(plan,terms);
 const inputs=terms.locks.map(input);
 const outputs=amounts.map(output=>({label:output.owner==="buyer"?"To buyer":output.owner==="seller"?"To seller":output.owner==="arbiter"?"Platform dispute fee":output.owner==="coordinator"?action==="cancel_early"?"To platform":"Platform fees":"Paired escrow",
  amount:String(output.amount),...(output.owner==="escrow"?{spendApproval:pairedApproval}:{person:output.owner==="buyer"||output.owner==="seller"?person(output.owner):platform})}));
 const signers:SigningParty[]=[{...own,signs:action==="ruling"?"Ruling & payout authorization":action==="cancel"?"Cancellation request":action==="refund"?"Cancellation agreement":"Exact payout",when:options.saved?"saved":"now"}];
 let note:string|undefined;
 if(action==="release")signers.push({...person("buyer"),signs:"Exact buyer payout",when:"saved"});
 else if(action==="ruling"){
  const approvers=options.approvers??d.approvers;
  for(const owner of ["buyer","seller"] as const)if(approvers==="either"||approvers===owner)signers.push({...person(owner),signs:"Approve signed ruling",when:approvers==="either"?"either":"later"});
 }else if(action==="accept_ruling")signers.push({...platform,signs:"Signed ruling",when:"saved"});
 else if(action==="bitcoin_ruling")signers.push({...platform,signs:"Bitcoin payout",when:"later"});
 else if(action==="withdraw"||action==="cancel_early"||action==="return_cancelled")signers.push({...platform,signs:"Exact payout",when:"later"});
 else if(action==="cancel"||action==="refund"){
  const peer=role==="buyer"?"seller":"buyer";
  signers.push({...person(peer),signs:request?"Cancellation agreement":"Saved cancellation request",when:request?"later":"saved"});
  const publicationDeposit=!terms.makerBondPaired&&terms.locks.some(lock=>lock.role==="maker_bond");
  if(publicationDeposit)signers.push({...platform,signs:"Publication deposit return",when:"later"});
  note=publicationDeposit
   ? `Both traders agree to cancel. The maker and Arket sign to return the original deposit.${terms.locks.length>1?" Both traders sign for the paired escrow inputs.":""}`
   : "Both traders sign to return the locked funds.";
 }
 if(action==="accept_ruling")note="The other trader does not need to be online.";
 if(action==="ruling"&&(options.approvers??d.approvers)==="either")note="The first accepted trader approval selects the payout. Both traders do not need to sign.";
 return {inputs,outputs,signers,transactionLabel:action==="ruling"?"Ruling":request?"Proposal":"Sign",effect:action==="ruling"?options.saved?"Review saved ruling":"Sign the ruling · payment follows approval":request?"Propose this return · no funds move yet":"Approve the exact payout",
  note};
}
