import type {Trade} from "../web/src/protocol";
import {details,roleOf,canCancelEarly,canCloseMakerTimeout,disputeWindowOpen,earlyReturnSummary,escrowRenewalPolicy,rulingSigner,rulingUsesBitcoin,type TradeDetails} from "../web/src/trade/model";
import {chatReadable,chatWritable,closedTrade,estimatedTrade} from "../web/src/trade/view";
import {currencyInfo,minorText,type ExchangeRate,type OfferTerms} from "../web/src/trade/catalog";
import {availableOfferMethods,offerDraft} from "../web/src/trade/offer-draft";
import type {AvailabilityState} from "../web/src/trade/offer-actions";
import {chatDeadline} from "../web/src/trade/payment-timing";
import {allowed,type OfferTimingPolicy} from "../web/src/trade/offer-limits";
import {allocateContributions} from "../web/src/trade/terms";
import {rotationTarget,sellerFunded} from "../web/src/trade/lifecycle";
import {fundingReviewState,tradeSigningDiagram,type TradeReview} from "../web/src/trade/signing";

export function policyView(policy:OfferTimingPolicy,currency?:string){
  const {offerLimits:limits,economics,fundingWindows}=policy;
  if(currency&&(!currencyInfo(currency)||!allowed(limits.currencies,currency)))
    throw new Error("Choose a currency available for new offers.");
  const methods=[...availableOfferMethods(policy,currency)];
  return {limits,economics,methods,fundingWindows,
    customMethod:methods.includes("custom")?"Use custom:Name and escape literal commas as \\, when creating an offer.":undefined};
}

export function draftTerms(args:Record<string,string>, policy:OfferTimingPolicy, rate:ExchangeRate, appearance:string):OfferTerms{
  const {role,description,amount,minimum,premium}=args;
  if(role!=="buyer"&&role!=="seller")throw new Error("Choose buyer or seller.");
  const currency=args.currency.toUpperCase(),methods=args.method.split(/(?<!\\),/).map(id=>id.trim().replaceAll("\\,",","));
  return offerDraft(policy,{currency,methods,description}).terms({
    role,appearance,rate,amount,minimum,premium,
    publicDuration:args.duration===undefined?undefined:Number(args.duration),
    fundingWindow:args.funding===undefined?undefined:Number(args.funding),
  });
}

// Only these display fields leave the browser. A full trade includes signed
// commands, payment material and recovery records that never go into the CLI.
export function summary(t:Trade,actor?:string,d=t.details?details(t):undefined) {
  const minimum=d?.minimumFiat??t.listing_display?.minimumFiat;
  return {
    id:t.id,state:t.state,revision:t.revision,eventAt:t.event_at,makerRole:t.maker_role,role:actor?roleOf(t,actor):undefined,
    sats:t.principal_sats,estimated:estimatedTrade(t),amount:minorText(t.fiat_minor,t.fiat_currency),currency:t.fiat_currency,
    minimum:minimum&&estimatedTrade(t)?minorText(minimum,t.fiat_currency):undefined,
    methods:d?.paymentOptions.map(p=>p.method)??t.listing_display?.methods,method:d?.taker?d.paymentMethod:undefined,
    premium:d||t.listing_display?(d?.premiumBps??t.listing_display?.premiumBps??0)/100:undefined,
    publicUntil:d?.publicUntil??t.listing_display?.publicUntil,
    makerDepositSats:t.maker_bond_sats,takerDepositSats:t.taker_bond_sats,
    makerFeeSats:t.maker_fee_sats,takerFeeSats:t.taker_fee_sats,
  };
}

// Hints for a human or agent. The worker still checks current state, exact
// approvals, membership and all financial admission rules before it signs.
function guidance(t:Trade,d:TradeDetails,actor:string,now:number,availability?:AvailabilityState) {
  const role=roleOf(t,actor),actions:string[]=[];
  const {action,offer,fundingWindowClosed,offerAvailable}=fundingReviewState(t,actor,{terms:d,now,availability});
  if(!role)return {actions:offerAvailable?["offer.take"]:[]};
  const isMaker=actor===t.maker,closed=closedTrade(t,actor,d);
  let next:string|undefined;
  const {pendingFunding}=offer;
  if(action==="publish"){
    actions.push("offer.publish");
    next="Review and publish the draft to lock your deposit.";
  }
  if(offer.discard)actions.push("offer.discard");
  if(offer.change){
    actions.push("offer."+offer.change);
    if(availability?.unknown)next=`Run offer ${offer.change} to check the saved result.`;
  }
  if(offer.renew&&!offer.renew.disabled)actions.push("offer.renew");
  if(offer.withdraw&&!offer.withdraw.disabled)actions.push("offer.withdraw");
  if(t.state==="matched"){
    const timedOut=t.taker&&canCloseMakerTimeout(t,t.taker,now,d);
    if(action==="lock"){
      actions.push("trade.lock");
      next="Fund the sale before the maker deadline. Then run trade sync to check escrow.";
    }else if(timedOut&&!isMaker){
      actions.push("trade.close-funding");
      next="Maker funding timed out. Recover your locked contribution.";
    }else if(!d.makerBondPaired&&!isMaker&&!d.outcome)next="Wait for maker funding. Run trade sync to check again. Do not pay yet.";
    else next=fundingWindowClosed&&!d.makerBondPaired?"Funding window closed. Run trade sync to check settlement.":
      "Run trade sync to finish securing escrow and allow the buyer wallet to authorize payout. Do not pay yet.";
    if(!timedOut&&canCancelEarly(t,actor,d))actions.push("trade.cancel-early");
  }
  const rotating=!!rotationTarget(d);
  if(t.state==="funded"&&role==="seller")next="Share payment instructions in chat and wait for the buyer to report payment.";
  if(t.state==="funded"&&role==="buyer"&&d.paymentReadyAt){
    actions.push("trade.paid");
    next=d.deadline&&now>=d.deadline*1000?"Payment window ended. Report only an already sent payment.":
      "Check the payment details in chat. Only report a payment after sending it.";
  }
  if(t.state==="payment_sent"&&role==="buyer")next="Wait for the seller to check receipt and release Bitcoin. Do not pay again.";
  if(t.state==="payment_sent"&&role==="seller"&&d.paymentReport&&!rotating){
    actions.push("trade.release");
    next="Check your own account for the full fiat payment before releasing Bitcoin.";
  }
  if(rotating)next="Escrow is updating. Run trade sync before paying or releasing. Report any payment already sent.";
  if(t.state==="releasing")next="Check trade show for completion. Run trade sync if the release was interrupted.";
  if(!closed&&["adjudicating","withdrawing","refunding"].includes(t.state))
    next="Settlement is pending. Run trade sync to continue the saved operation.";
  if(t.state==="refunding"&&d.outcome==="refund")
    next=role==="seller"?"Run trade sync to finish returning both traders' funds.":
      "Wait for the seller to run trade sync and complete the refund.";
  if(t.state==="adjudicating"&&role!==d.executor)next="Waiting for the other trader to complete the approved payment.";
  if(["funded","payment_sent"].includes(t.state)&&!d.outcome&&!rotating&&!pendingFunding&&d.locks.length===2)
    actions.push("trade.cancel");
  if(t.state==="cancelling"){
    if(d.cancellation?.command.actor===actor)actions.push("trade.retract");
    else actions.push(...(rotating?[]:["trade.refund"]),"trade.decline");
  }
  const early=d.earlyCancellation;
  if(t.state==="refunding"&&early){
    if(early.makerTimeout&&isMaker)next="The funding deadline passed. Check trade show for deposit settlement.";
    else if(!early.makerTimeout&&early.consent.command.actor!==actor&&!early.returns[actor]&&earlyReturnSummary(t,actor,d)?.ownReturn){
      actions.push("trade.return-cancelled");
      next="Run trade return-cancelled to recover your locked funds.";
    }
  }
  if(!closed&&(t.state==="matched"||chatReadable(t))&&!d.evidence?.[actor]&&!d.ruling){
    const deadline=chatDeadline(d);
    actions.push("trade.chat");
    if((!deadline||now<deadline*1000)&&(chatWritable(t)||t.state==="matched"&&(role==="buyer"||sellerFunded(t,d))))
      actions.push("trade.message");
  }
  if(["matched","funded","payment_sent","cancelling"].includes(t.state)&&d.makerBondPaired&&d.locks.length===2&&
    !d.outcome&&!pendingFunding&&disputeWindowOpen(d,now))actions.push("trade.dispute");
  if(d.dispute){
    actions.push("trade.case");
    if(t.state==="disputed"&&!d.ruling&&!d.priorRuling){
      actions.push("trade.reply");
      if(!d.evidence?.[actor]&&d.statementDeadline&&now<d.statementDeadline*1000)actions.push("trade.evidence");
    }
    if(t.state==="disputed"&&d.ruling&&rulingSigner(t,role,d)&&!d.rulingSelection)actions.push("trade.accept-ruling");
    if(rulingUsesBitcoin(t,d))next="This dispute already uses unilateral exit. Continue in the full app.";
  }
  const renewal=escrowRenewalPolicy(t,d,actor);
  if(renewal.quiet||renewal.eligible)actions.push("trade.renew-escrow");
  if(!closed)actions.push("trade.sync");
  return {next,actions};
}

export function room(t:Trade,actor="",now=Date.now(),availability?:AvailabilityState) {
  const d=details(t),award=d.allocation&&allocateContributions(t,d.allocation);
  return {...summary(t,actor,d),...guidance(t,d,actor,now,availability),description:d.contractDescription,
    paymentOptions:d.paymentOptions.map(({method,seconds,chatSeconds})=>({method,seconds,chatSeconds})),
    swiftRoute:d.swift?.route,fundingWindow:d.directFunding.fundingWindow,autoSaleLimitSats:d.directFunding.autoPairSellerMaxSats,
    duration:d.publicDuration,draftExpiresAt:d.draftExpiresAt,fundingDeadline:d.fundingDeadline,paymentReadyAt:d.paymentReadyAt,
    deadline:d.deadline,chatDeadline:chatDeadline(d),escrowExpiresAt:d.escrowExpiresAt,statementDeadline:d.statementDeadline,
    statementSubmitted:d.dispute?!!d.evidence?.[actor]:undefined,
    rulingSats:award&&{buyer:String(award.buyer),seller:String(award.seller),arbiter:String(award.arbiter)},
  };
}

export function signing(review:TradeReview){
  if(review.paymentReport)return review.paymentReport;
  const plan=tradeSigningDiagram(review);
  const early=review.earlyReturn;
  return {
    effect:plan?.effect,note:plan?.note,authorization:plan?.signers.find(s=>s.when==="now")?.signs,
    depositTerms:review.depositTerms,
    lockSats:review.funding?String(review.amount):undefined,feeSats:review.funding?review.feeSats:undefined,
    penaltySats:early?.kind==="voluntary"?String(early.penalty):undefined,
    compensationSats:early?.kind==="closure"?String(early.compensation):undefined,
    compensationUnlockAt:early?.kind==="closure"?early.unlockAt:undefined,
    returnSats:early?.ownReturn.toString(),
    inputs:plan?.inputs.map(({label,amount})=>({label,sats:amount})),
    outputs:plan?.outputs.map(({label,amount,detail})=>({label,sats:amount,detail})),
  };
}
