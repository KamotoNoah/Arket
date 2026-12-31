import {closedTrade,estimatedTrade} from "./view";
import {POLICY,type Trade} from "../protocol";
import {offerActions,type AvailabilityState} from "./offer-actions";
import type {FundingRequest} from "./funding-request";
import type {SigningDiagram,SigningPerson,SigningParty} from "../ui/SigningFlow";
import {sameReleaseAfterRenewalApproval,contributionTotal,details,earlyReturnAmounts,fundingClosurePlan,fundingContributions,makerTimeoutSplit,payoutAmounts,roleOf,settlementPlan,type Participant,type RulingApprovers,type TradeDetails} from "./model";
import {canCancelEarly,canCloseMakerTimeout,jointPaymentReady,makerBondMaturity,sameReviewTerms} from "./lifecycle";
import {automaticPairingLimit,publicationAmounts,contributionLabel,contributionOwner,DEFAULT_ECONOMICS,percentText,type Allocation} from "./terms";

type SigningAction="publish"|"match"|"lock"|"release"|"withdraw"|"cancel_early"|"return_cancelled"|"cancel"|"refund"|"dispute"|"accept_ruling"|"ruling"|"bitcoin_ruling";
type TraderReviewAction=Exclude<SigningAction,"ruling"|"bitcoin_ruling">|"paid";
type MatchChoice={appearance:string;method:string};
type ReviewAction={action:"match";choice:MatchChoice;offer:Trade}|{action:Exclude<TraderReviewAction,"match">;automatic?:boolean;availableSats?:string};

export function isFundingAction(action:string):action is FundingRequest["action"]{
 return action==="publish"||action==="lock"||action==="match";
}

type FundingContext={terms?:TradeDetails;available?:boolean;pending?:boolean;now?:number;availability?:AvailabilityState};

// A saved operation can outlive the deadline. Keep it visible for recovery,
// but never authorize a second contribution through a fresh review.
export function fundingReviewState(trade:Trade,actor:string,{terms:d=details(trade),available=true,pending=false,now=Date.now(),availability}:FundingContext={}){
 const role=roleOf(trade,actor);
 const offer=offerActions(trade,actor,{terms:d,now,pending,availability});
 const fundingTermsAvailable=!offer.retired&&trade.policy_id===POLICY&&!!makerBondMaturity(d);
 const offerAvailable=available&&trade.state==="listed"&&fundingTermsAvailable&&!offer.expired;
 const fundingWindowClosed=trade.state==="matched"&&!!d.fundingDeadline&&now>=d.fundingDeadline*1000;
 const waitingForMakerPairing=trade.state==="matched"&&!d.makerBondPaired&&!d.outcome;
 const sellerSecureReview=waitingForMakerPairing&&actor===trade.maker&&role==="seller";
 const targets=role&&(!waitingForMakerPairing||sellerSecureReview)&&!d.outcome&&["draft","matched"].includes(trade.state)
  ?fundingContributions(trade,actor,d):[];
 let action:FundingRequest["action"]|undefined;
 if(offer.publish&&targets.length)action="publish";
 else if(actor&&!pending&&!offer.pendingFunding&&!d.rollover&&!d.outcome){
  if(!role&&offerAvailable)action="match";
  if(targets.length&&sellerSecureReview&&!fundingWindowClosed)action="lock";
 }
 return {action,targets,offer,offerAvailable,
  fundingWindowClosed,waitingForMakerPairing};
}

function captureEarlyReturn(trade:Trade,actor:string,action:TraderReviewAction,d:TradeDetails,now:number){
 if(action!=="cancel_early"&&action!=="return_cancelled")return;
 const closure=action==="cancel_early"?fundingClosurePlan(trade,actor,now,d):undefined;
 const plan=closure??settlementPlan(trade,{outcome:"early_refund",actor,parsed:d});
 const amounts=earlyReturnAmounts(plan),role=roleOf(trade,actor)!;
 const ownReturn=amounts[role];
 if(action==="return_cancelled")return {kind:"independent" as const,plan,ownReturn};
 if(closure){
  // Only the original, unpaired deposit carries the no-show timelock.
  const unlockAt=d.makerBondPaired?undefined:makerBondMaturity(d);
  return {kind:"closure" as const,plan,ownReturn,compensation:makerTimeoutSplit(trade).compensation,unlockAt};
 }
 const compensation=amounts[role==="buyer"?"seller":"buyer"],platformFee=amounts.coordinator;
 return {kind:"voluntary" as const,plan,ownReturn,compensation,platformFee,penalty:compensation+platformFee};
}

function paymentReportReview(trade:Trade,terms:TradeDetails,feeSats:string){
 const buyer=payoutAmounts(trade,terms).find(output=>output.owner==="buyer");
 if(!buyer)throw new Error("The buyer’s payout is missing.");
 return {
  buyerPayoutSats:String(buyer.amount),feeSats,
  effect:!terms.payout&&!terms.readinessProof&&jointPaymentReady(terms)
    ?"Report only a payment you already sent. Keep your wallet unlocked to approve the Bitcoin payout."
    :"The Bitcoin stays in escrow until release.",
  authorization:"You authorize the seller, Arket’s arbitrator and the Ark provider to release the same payout after escrow renewal without you signing again. Amounts and destinations stay fixed.",
 };
}

export function depositTerms(side:"maker"|"taker",economics=DEFAULT_ECONOMICS,separateOnly=false){
 const {depositBps,slashBps,slashPlatformBps}=economics;
 const trigger=side==="maker"?"cancel early or miss the funding deadline":"cancel early";
 return `Deposit · ${percentText(depositBps)}%. ${separateOnly?"With separate funding, if":"If"} you ${trigger}, the penalty is ${percentText(slashBps)}% of your matched deposit. The other trader receives ${percentText(10000-slashPlatformBps)}% of the penalty and the platform receives ${percentText(slashPlatformBps)}%.`;
}

function snapshot(trade:Trade){
 return {...trade,economics:trade.economics&&{...trade.economics}};
}

export function captureTradeReview(current:Trade, actor:string, session:string|undefined, requested:ReviewAction,now=Date.now()){
 const trade=snapshot(current);
 const terms=details(trade);
 const funding=isFundingAction(requested.action);
 const pairingLimit=requested.action==="publish"?automaticPairingLimit(trade,terms):undefined;
 // Snapshot which outputs are created now. A balance update cannot change
 // the reviewed transaction from deposit-only to deposit plus sale.
 const autoPairLimitSats=requested.action==="publish"&&requested.automatic!==false?pairingLimit:undefined;
 // The seller's available coins determine whether funding can be combined.
 // Describe both paths before either trader gives permission.
 const jointTerms=terms.directFunding?.readyOnJoint&&trade.maker_role==="buyer"&&
  (autoPairLimitSats==="0"||requested.action==="match"&&terms.offlinePairing?.joint)
  ?"Joint funding starts chat and the payment clock at match, even if the buyer is offline. The seller gets no compensation for delayed payout approval. A refund requires both traders’ consent. Either can open a dispute after the funding window. With separate funding, the buyer’s approval deadline and deposit penalty still apply."
  :undefined;
 const amounts=requested.action==="publish"?publicationAmounts(trade,terms,autoPairLimitSats):undefined;
 const deferSale=!!amounts?.spendable&&requested.action==="publish"&&requested.availableSats!==undefined&&
  amounts.required>BigInt(requested.availableSats);
 const feeSats=actor===trade.maker?trade.maker_fee_sats:trade.taker_fee_sats;
 return {
  ...requested,trade,actor,session,terms,funding,pairingLimit,autoPairLimitSats,deferSale,jointTerms,
  automaticRequired:amounts?.required,
  publication:deferSale?publicationAmounts(trade,terms):amounts,
  // The taker's priced selection differs from the original public offer.
  source:requested.action==="match"?snapshot(requested.offer):trade,
  paymentReport:requested.action==="paid"?paymentReportReview(trade,terms,feeSats):undefined,
  depositTerms:funding?depositTerms(requested.action==="match"?"taker":"maker",trade.economics,!!jointTerms):undefined,
  amount:funding?contributionTotal(fundingContributions(trade,actor,terms,requested.action==="match")):0n,
  feeSats,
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
  &&(review.action!=="withdraw"||offerActions(trade,actor,context).withdraw?.disabled===false)
  &&(review.action!=="cancel_early"||canCancelEarly(trade,actor,review.terms)&&
    canCloseMakerTimeout(trade,actor,context?.now??Date.now(),review.terms)===(review.earlyReturn?.kind==="closure"))
  &&(review.action!=="release"||!closedTrade(trade)&&
    (!!review.terms.payout||!!review.terms.readinessProof||!jointPaymentReady(review.terms)));
}

const platform={label:"Platform",platform:true} as const;
const face=(label:string,person?:Pick<Participant,"actor"|"appearance">):SigningPerson=>({label,...(person?{publicKey:person.actor,appearance:person.appearance}:{})});

// One display projection of the existing terms. Amounts come from the same
// funding/allocation/payout functions as execution; no signing or selection.
export type SigningReview=TradeReview
 | {trade:Trade;actor:string;action:"ruling";allocation:Allocation;approvers?:RulingApprovers;saved?:boolean}
 | {trade:Trade;actor:string;action:"bitcoin_ruling"};

export function tradeSigningDiagram(review:SigningReview,publicationView:"deposit"|"outputs"="deposit"):SigningDiagram|undefined{
 const {trade,action,actor}=review;
 if(action==="paid")return;
 const d="terms" in review?review.terms:details(trade),taking=action==="match";
 const early="earlyReturn" in review?review.earlyReturn:undefined;
 const saved=action==="ruling"&&review.saved;
 const role=taking?(trade.maker_role==="buyer"?"seller":"buyer"):roleOf(trade,actor);
 const taker=taking?{actor,appearance:review.choice.appearance}:d.taker;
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
 if("funding" in review&&review.funding){
  const total=review.amount;
  const publicationDeposit=action==="publish";
  const amounts=review.publication;
  // The chart shows what locks. A detailed output review also covers the
  // spendable sale funds that stay in the wallet.
  const depositOnly=publicationView==="deposit"&&publicationDeposit&&role==="seller"&&!amounts?.reserved;
  const automatic=review.autoPairLimitSats!==undefined;
  const buyerPairing=trade.maker_role==="buyer"&&(automatic||taking&&!!d.offlinePairing);
  const penalty=review.jointTerms?review.jointTerms+" ":
    buyerPairing?"After pairing, Arket enforces the deadline using the seller’s advance approval. The penalty has no timelock. ":"";
  const signs=automatic?role==="buyer"?"Lock and pair only your deposit on match":"Lock the deposit and authorize the sale on match":
   review.jointTerms?"Lock your contribution and approve one free joint renewal, or the buyer’s deposit split on a separate funding timeout":
   taking&&role==="seller"&&d.offlinePairing?"Lock your contribution and approve the buyer’s deposit split if they miss the deadline":"Fund your contribution";
  const source=action==="lock"&&role==="seller"&&!d.makerBondPaired?d.locks.find(l=>l.role==="maker_bond"):undefined;
  return {...(depositOnly?{inputLabel:"From",outputLabel:"To"}:{}),
   inputs:[...(source?[input(source)]:[]),depositOnly?{label:"Your wallet",person:own,amount:String(total)}:
    {label:"Your wallet VTXOs",person:own,detail:"Selected after approval",amount:String(amounts?.required??total)}],
   outputs:[{label:publicationDeposit?"Locked deposit":role==="seller"?"Your sale and deposit":"Your deposit",amount:String(total+BigInt(source?.value??0)),
     spendApproval:publicationDeposit?{parties:[own,platform],help:buyerPairing?
       "Arket and the Ark provider can move only this deposit into the matched trade’s escrow.":
       automatic?
       "Arket and the Ark provider can move the approved funds into this trade’s escrow when matched. After the timelock they can settle a no-show claim.":
       "Normally, you and Arket both sign (2-of-2). After the timelock, Arket and the Ark provider can settle a no-show claim."}:pairedApproval},
     ...(!depositOnly&&amounts?.spendable?[{label:"Spendable in your wallet",person:own,amount:String(amounts.spendable),detail:"Spending this output disables automatic funding."}]:[]),
     ...(amounts?.reserved?[{label:"Set aside in your wallet",person:own,amount:String(amounts.reserved)}]:[])],
   signers:[{...own,signs,when:"now"},...(source||automatic?[{...platform,signs:"Move the publication deposit",when:"later" as const}]:[])],effect:`Lock ${total.toLocaleString()} sats`,
   note:penalty+(role==="buyer"&&!review.jointTerms
     ?"Your wallet approves one free escrow renewal when payment opens. Either unlocked wallet can approve later free renewals. Any fee needs your approval."
     :"Either unlocked wallet can approve free escrow renewals. Any fee needs your approval.")};
 }
 const statement=action==="dispute",request=action==="cancel";
 if(statement)return {inputs:d.locks.map(input),
  outputs:[{label:"Same escrow",detail:"Funds stay locked"}],signers:[{...own,signs:"Dispute request and one free renewal",when:"now"},
    {...platform,signs:"Escrow renewal if needed",when:"later"}],effect:"Open a dispute · funds stay locked",transactionLabel:"Request",
  note:"Renewal keeps the amounts and signing rules unchanged."};
 const plan=early?.plan??(action==="withdraw"?settlementPlan(trade,{outcome:"withdrawal",parsed:d})
  :action==="cancel"||action==="refund"?settlementPlan(trade,{outcome:"refund",parsed:d})
  :action==="ruling"?settlementPlan(trade,{outcome:"dispute",allocation:review.allocation,parsed:d})
  :settlementPlan(trade,{parsed:d}));
 const terms=plan.details,amounts=payoutAmounts(plan,terms);
 const inputs=terms.locks.map(input);
 const outputs=amounts.map(output=>({label:output.owner==="buyer"?"To buyer":output.owner==="seller"?"To seller":output.owner==="arbiter"?"Platform dispute fee":output.owner==="coordinator"?action==="cancel_early"?"To platform":"Platform fees":"Paired escrow",
  amount:String(output.amount),...(output.owner==="escrow"?{spendApproval:pairedApproval}:{person:output.owner==="buyer"||output.owner==="seller"?person(output.owner):platform})}));
 const signers:SigningParty[]=[{...own,signs:early?.kind==="closure"?"Funding closure":action==="ruling"?"Ruling & payout authorization":action==="cancel"?"Cancellation request":action==="refund"?"Cancellation agreement":"Exact payout",when:saved?"saved":"now"}];
 let note:string|undefined;
 if(action==="release"){
   if(d.readinessProof&&!d.payout&&d.paymentReport){
     signers.push({...person("buyer"),signs:"Agreed payout after renewal in the signed payment report",when:"saved"},
       {...platform,signs:"Co-sign the renewed payout",when:"later"});
     note="You, Arket’s arbitrator and the Ark provider sign the transaction spending the renewed escrow.";
   }else signers.push({...person("buyer"),signs:"Exact buyer payout",when:"saved"});
 }
 else if(action==="ruling"){
  const approvers=review.approvers??d.approvers;
  for(const owner of ["buyer","seller"] as const)if(approvers==="either"||approvers===owner)signers.push({...person(owner),signs:"Approve signed ruling",when:approvers==="either"?"either":"later"});
 }else if(action==="accept_ruling")signers.push({...platform,signs:"Signed ruling",when:"saved"});
 else if(action==="bitcoin_ruling")signers.push({...platform,signs:"Unilateral exit payout",when:"later"});
 else if(early?.kind==="closure"){
  signers.push({...platform,signs:"Return the taker’s contribution",when:"later"});
  note=early.unlockAt?"Your share of the maker’s deposit is paid separately after its timeout.":
   "Your share of the buyer’s deposit is paid separately using the approval you gave when accepting.";
 }
 else if(action==="withdraw"||early)signers.push({...platform,signs:"Exact payout",when:"later"});
 else if(action==="cancel"||action==="refund"){
  const peer=role==="buyer"?"seller":"buyer";
  signers.push({...person(peer),signs:request?"Cancellation agreement":"Saved cancellation request",when:request?"later":"saved"});
  const publicationDeposit=!terms.makerBondPaired&&terms.locks.some(lock=>lock.role==="maker_bond");
  if(publicationDeposit)signers.push({...platform,signs:"Publication deposit return",when:"later"});
  note=publicationDeposit
   ? `Both traders agree to cancel. The maker and Arket sign to return the original deposit.${terms.locks.length>1?" Both traders sign for the paired escrow inputs.":""}`
   : "Both traders sign to return the locked funds.";
 }
 if(action==="ruling"&&(review.approvers??d.approvers)==="either")note="The first trader to approve selects the payout.";
 return {inputs,outputs,signers,transactionLabel:action==="ruling"?"Ruling":request?"Proposal":"Sign",effect:action==="ruling"?saved?"Review saved ruling":"Sign the ruling · payment follows approval":request?"Propose this return · no funds move yet":"Approve the exact payout",
  note};
}
