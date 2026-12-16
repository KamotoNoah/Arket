import {closedTrade,estimatedTrade} from "./view";
import {POLICY,type Trade} from "../protocol";
import {activeSignerAfter} from "../deployment";
import {expiredOffer,inactiveDraft} from "./catalog";
import type {FundingRequest} from "./funding-request";
import type {SigningDiagram,SigningPerson,SigningParty} from "../ui/SigningFlow";
import {sameReleaseAfterRenewalApproval,canCancelEarly,canCloseMakerTimeout,contributionTotal,details,earlyReturnAmounts,fundingClosurePlan,fundingContributions,makerTimeoutSplit,payoutAmounts,roleOf,settlementPlan,type Participant,type RulingApprovers,type TradeDetails} from "./model";
import {sameReviewTerms} from "./lifecycle";
import {contributionLabel,contributionOwner,validFundingWindow,type Allocation} from "./terms";

export type SigningAction="publish"|"match"|"lock"|"release"|"withdraw"|"cancel_early"|"return_cancelled"|"cancel"|"refund"|"dispute"|"accept_ruling"|"ruling"|"bitcoin_ruling";
type TraderReviewAction=Exclude<SigningAction,"ruling"|"bitcoin_ruling">|"paid";
type MatchChoice={appearance:string;method:string};
type ReviewAction={action:"match";choice:MatchChoice;offer:Trade}|{action:Exclude<TraderReviewAction,"match">};

export function isFundingAction(action:string):action is FundingRequest["action"]{
 return action==="publish"||action==="lock"||action==="match";
}

type FundingContext={terms?:TradeDetails;available?:boolean;pending?:boolean;now?:number};

// A saved operation can outlive the deadline. Keep it visible for recovery,
// but never authorize a second contribution through a fresh review.
export function fundingReviewState(trade:Trade,actor:string,{terms:d=details(trade),available=true,pending=false,now=Date.now()}:FundingContext={}){
 const role=roleOf(trade,actor);
 const pendingFunding=Object.keys(d.funding??{}).length>0;
 const retiredOffer=!!activeSignerAfter(d.operator);
 const retiredDraft=trade.state==="draft"&&retiredOffer&&!pendingFunding&&!pending;
 const draftInactive=inactiveDraft(trade,now);
 const fundingTermsAvailable=!retiredOffer&&trade.policy_id===POLICY&&!!d.directFunding&&validFundingWindow(d.directFunding.fundingWindow);
 const offerAvailable=available&&trade.state==="listed"&&fundingTermsAvailable&&!expiredOffer(trade,now,trade.listing_display??d);
 const fundingWindowClosed=trade.state==="matched"&&!!d.fundingDeadline&&now>=d.fundingDeadline*1000;
 const waitingForMakerPairing=!!d.directFunding&&trade.state==="matched"&&!d.makerBondPaired&&!d.outcome;
 const sellerSecureReview=waitingForMakerPairing&&actor===trade.maker&&role==="seller";
 const targets=role&&(!waitingForMakerPairing||sellerSecureReview)&&!d.outcome&&["draft","matched"].includes(trade.state)
  ?fundingContributions(trade,actor,d):[];
 let action:FundingRequest["action"]|undefined;
 if(actor&&!pending&&!pendingFunding&&!d.rollover&&!d.outcome){
  if(!role&&offerAvailable)action="match";
  if(targets.length&&trade.state==="draft"&&actor===trade.maker&&!d.locks.length&&!draftInactive&&!retiredOffer)action="publish";
  if(targets.length&&trade.state==="matched"&&!fundingWindowClosed)action="lock";
 }
 return {action,targets,pendingFunding,retiredOffer,retiredDraft,draftInactive,fundingTermsAvailable,offerAvailable,
  fundingWindowClosed,waitingForMakerPairing,sellerSecureReview};
}

function captureEarlyReturn(trade:Trade,actor:string,action:TraderReviewAction,d:TradeDetails,now:number){
 if(action!=="cancel_early"&&action!=="return_cancelled")return;
 const closure=action==="cancel_early"?fundingClosurePlan(trade,actor,now,d):undefined;
 const plan=closure??settlementPlan(trade,{outcome:"early_refund",actor,parsed:d});
 const amounts=earlyReturnAmounts(plan),role=roleOf(trade,actor)!;
 const ownReturn=amounts[role];
 if(action==="return_cancelled")return {kind:"independent" as const,ownReturn};
 if(closure){
  // The taker's return and the later claim on the maker's deposit settle separately.
  const unlockAt=d.latestMatchAt&&d.directFunding?d.latestMatchAt+d.directFunding.fundingWindow:undefined;
  return {kind:"closure" as const,ownReturn,compensation:makerTimeoutSplit(trade).compensation,unlockAt};
 }
 const compensation=amounts[role==="buyer"?"seller":"buyer"],platformFee=amounts.coordinator;
 return {kind:"voluntary" as const,ownReturn,compensation,platformFee,penalty:compensation+platformFee};
}

export function captureTradeReview(trade:Trade, actor:string, session:string|undefined, requested:ReviewAction,now=Date.now()){
 const terms=details(trade);
 const funding=isFundingAction(requested.action);
 // The taker's priced selection differs from the original public offer.
 const source=requested.action==="match"?requested.offer:trade;
 return {
  ...requested,trade:{...trade},actor,session,terms,funding,
  source:{...source,economics:source.economics&&{...source.economics}},
  buyerPayout:requested.action==="paid"?payoutAmounts(trade,terms).find(output=>output.owner==="buyer")?.amount:undefined,
  amount:funding?contributionTotal(fundingContributions(trade,actor,terms,requested.action==="match")):0n,
  fee:BigInt(actor===trade.maker?trade.maker_fee_sats:trade.taker_fee_sats),
  estimatedFee:requested.action!=="match"&&estimatedTrade(trade),
  earlyReturn:captureEarlyReturn(trade,actor,requested.action,terms,now),
  lockedDeposit:terms.locks.some(lock=>lock.role===(actor===trade.maker?"maker_bond":"taker_bond"))?BigInt(actor===trade.maker?trade.maker_bond_sats:trade.taker_bond_sats):0n,
 };
}

export type TradeReview=ReturnType<typeof captureTradeReview>;

export function reviewAfterRenewalApproval(review:TradeReview|undefined,trade:Trade){
 if(review?.action!=="release"||!sameReleaseAfterRenewalApproval(review.trade,trade,review.actor))return review;
 return captureTradeReview(trade,review.actor,review.session,{action:"release"});
}

export function tradeReviewIsCurrent(review:TradeReview, trade:Trade,actor:string,session:string|undefined,context?:FundingContext){
 return review.actor===actor&&review.session===session&&sameReviewTerms(review.source,trade)
  &&(!review.funding||fundingReviewState(trade,actor,context).action===review.action)
  &&(review.action!=="cancel_early"||canCancelEarly(trade,actor,review.terms)&&
    canCloseMakerTimeout(trade,actor,context?.now??Date.now(),review.terms)===(review.earlyReturn?.kind==="closure"))
  &&(review.action!=="release"||!closedTrade(trade));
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
  const combined=owner==="seller"&&(lock.role==="taker_bond"||d.makerBondPaired);
  const label=combined?(owner===role?"Your sale and deposit":"Sale and seller’s deposit"):
    owner===role?"Your deposit":contributionLabel(lock.role,trade.maker_role);
  return {label,amount:String(lock.value),outpoint:`${lock.txid}:${lock.vout}`,person:person(owner)};
 };
 if(isFundingAction(action)){
  const total=contributionTotal(fundingContributions(trade,actor,d,taking));
  const publicationDeposit=action==="publish";
  const reserved=publicationDeposit?d.directFunding?.autoPairSellerMaxSats:undefined;
  const source=action==="lock"&&role==="seller"&&!d.makerBondPaired?d.locks.find(l=>l.role==="maker_bond"):undefined;
  return {inputs:[...(source?[input(source)]:[]),{label:"Your wallet VTXOs",person:own,detail:"Selected after approval",amount:String(total+BigInt(reserved??0))}],
   outputs:[{label:publicationDeposit?"Locked deposit":role==="seller"?"Your sale and deposit":"Your deposit",amount:String(total+BigInt(source?.value??0)),
     spendApproval:publicationDeposit?{parties:[own,platform],help:"Normally, you and Arket both sign (2-of-2). After the timelock, Arket and the Ark provider can settle a no-show claim."}:pairedApproval},
     ...(reserved?[{label:"Set aside in your wallet",person:own,amount:reserved}]:[])],
   signers:[{...own,signs:"Fund your contribution",when:"now"},...(source?[{...platform,signs:"Move the publication deposit",when:"later" as const}]:[])],effect:`Lock ${total.toLocaleString()} sats`};
 }
 const statement=action==="dispute",request=action==="cancel";
 if(statement)return {inputs:d.locks.map(input),
  outputs:[{label:"Same escrow VTXOs",detail:"Funds stay locked"}],signers:[{...own,signs:"Dispute request and zero-fee renewal authorization",when:"now"},
    {...platform,signs:"Escrow renewal if needed",when:"later"}],effect:"Open a dispute · funds stay locked",transactionLabel:"Request",
  note:"A renewal keeps both escrow amounts and the same approval rules."};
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
 if(action==="release"){
   if(d.readinessProof&&!d.payout&&d.paymentReport){
     signers.push({...person("buyer"),signs:"Agreed payout after renewal in the signed payment report",when:"saved"},
       {...platform,signs:"Co-sign the renewed payout",when:"later"});
     note="You, Arket’s arbitrator and the Ark provider sign the transaction spending the renewed escrow.";
   }else signers.push({...person("buyer"),signs:"Exact buyer payout",when:"saved"});
 }
 else if(action==="ruling"){
  const approvers=options.approvers??d.approvers;
  for(const owner of ["buyer","seller"] as const)if(approvers==="either"||approvers===owner)signers.push({...person(owner),signs:"Approve signed ruling",when:approvers==="either"?"either":"later"});
 }else if(action==="accept_ruling")signers.push({...platform,signs:"Signed ruling",when:"saved"});
 else if(action==="bitcoin_ruling")signers.push({...platform,signs:"Unilateral exit payout",when:"later"});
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
