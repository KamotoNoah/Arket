import type {Trade} from "../web/src/protocol";
import {details,roleOf,canCancelEarly,canCloseMakerTimeout,disputeWindowOpen,earlyReturnSummary,escrowRenewalPolicy,rulingSigner,rulingUsesBitcoin,type TradeDetails} from "../web/src/trade/model";
import {chatReadable,chatWritable,closedTrade,estimatedTrade} from "../web/src/trade/view";
import {currencyInfo,currencyMinor,minorText,parsePremium,paymentMethods,satsForFiat,validContractDescription,validPaymentMethods,type ExchangeRate,type OfferTerms} from "../web/src/trade/catalog";
import {makerFundingPolicy,methodAvailable,offerPaymentSchedule,chatDeadline} from "../web/src/trade/payment-timing";
import {allowed,listingPolicyIssue,type OfferTimingPolicy} from "../web/src/trade/offer-limits";
import {allocateContributions,DEFAULT_ECONOMICS,tradeRange} from "../web/src/trade/terms";
import {rotationTarget,sellerFunded} from "../web/src/trade/lifecycle";
import {fundingReviewState,tradeSigningDiagram,type TradeReview} from "../web/src/trade/signing";

export function policyView(policy:OfferTimingPolicy,currency?:string){
  const {offerLimits:limits,economics,fundingWindows,swiftProfiles}=policy;
  if(currency&&(!currencyInfo(currency)||!allowed(limits.currencies,currency)))
    throw new Error("Choose a currency available for new offers.");
  const windows=new Set(policy.paymentWindows.map(rule=>rule.method));
  const methods=paymentMethods.map(m=>m.id).filter(id=>windows.has(id)&&allowed(limits.methods,id)&&
    (!currency||methodAvailable(id,currency,swiftProfiles)));
  return {limits,economics,methods,fundingWindows,
    customMethod:methods.includes("custom")?"Use custom:Name and escape literal commas as \\, when creating an offer.":undefined};
}

// Keep currency precision, timing and admissible amounts identical to the web wizard.
export function draftTerms(args:Record<string,string>, policy:OfferTimingPolicy, rate:ExchangeRate, appearance:string):OfferTerms{
  const {role}=args,contractDescription=args.description?.replace(/^[ \t\n]+|[ \t\n]+$/g,"")||undefined;
  if(role!=="buyer"&&role!=="seller")throw new Error("Choose buyer or seller.");
  const currency=args.currency.toUpperCase(),methods=args.method.split(/(?<!\\),/).map(id=>id.trim().replaceAll("\\,",","));
  const {offerLimits:limits,swiftProfiles}=policy;
  const premiumBps=parsePremium(args.premium??"0"),publicDuration=Number(args.duration??limits.defaultListing);
  const issue=listingPolicyIssue(limits,currency,methods,premiumBps,publicDuration);
  if(issue)throw new Error(issue);
  if(!validPaymentMethods(methods)||methods.some(m=>!methodAvailable(m,currency,swiftProfiles)))
    throw new Error("Choose available payment method IDs from market policy.");
  const swift=methods.includes("swift")?swiftProfiles?.find(p=>p.currency===currency):undefined;
  const {paymentOptions}=offerPaymentSchedule(methods,{},policy.paymentWindows,swift);
  const windows=makerFundingPolicy(methods,policy),fundingWindow=Number(args.funding??windows?.default);
  if(paymentOptions.length!==methods.length||!windows?.choices.includes(fundingWindow))
    throw new Error("Choose supported payment and funding windows.");
  if(!validContractDescription(contractDescription??""))throw new Error("Use up to 1,000 characters of plain text for the description.");
  const fiat=currencyMinor(args.amount,currency),minimumFiat=currencyMinor(args.minimum??args.amount,currency);
  if(BigInt(minimumFiat)>BigInt(fiat)||BigInt(fiat)>BigInt(limits.maxFiatMinor))throw new Error("Check the fiat range against market policy.");
  if(rate.currency!==currency)throw new Error("The currency changed. Review the offer again.");
  const minimum=satsForFiat(minimumFiat,rate,premiumBps),principal=satsForFiat(fiat,rate,premiumBps);
  const economics=policy.economics??DEFAULT_ECONOMICS;
  if(BigInt(minimum)<BigInt(economics.minSats)||BigInt(principal)>BigInt(economics.maxSats))
    throw new Error("Choose an amount worth "+tradeRange(economics)+" at the offer price.");
  return {role,contractDescription,currency,paymentOptions,swift,premiumBps,publicDuration,fundingWindow,appearance,rate,
    fiat,minimumFiat,minimum,principal,reserve:policy.escrowReserve,economics:policy.economics};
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
function guidance(t:Trade,d:TradeDetails,actor:string,now:number) {
  const role=roleOf(t,actor),actions:string[]=[];
  const {action,draftInactive,retiredOffer,pendingFunding,fundingWindowClosed,offerAvailable}=fundingReviewState(t,actor,{terms:d,now});
  if(!role)return {actions:offerAvailable?["offer.take"]:[]};
  const isMaker=actor===t.maker,closed=closedTrade(t,actor,d);
  let next:string|undefined;
  if(t.state==="draft"&&!draftInactive){
    if(action==="publish"){
      actions.push("offer.publish");
      next="Review and publish the draft to lock your deposit.";
    }
    if(!pendingFunding&&!d.rollover&&!d.locks.length)actions.push("offer.discard");
  }
  if(isMaker&&["listed","paused","withdrawn"].includes(t.state)){
    if(!retiredOffer&&d.publicUntil&&now>=d.publicUntil*1000)actions.push("offer.renew");
    else if(t.state==="listed"&&!retiredOffer&&d.publicUntil)actions.push("offer.pause");
    else if(t.state==="paused"&&d.publicUntil&&!retiredOffer)actions.push("offer.resume");
    if(t.state!=="withdrawn")actions.push("offer.withdraw");
  }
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

export function room(t:Trade,actor="",now=Date.now()) {
  const d=details(t),award=d.allocation&&allocateContributions(t,d.allocation);
  return {...summary(t,actor,d),...guidance(t,d,actor,now),description:d.contractDescription,
    paymentOptions:d.paymentOptions.map(({method,seconds,chatSeconds})=>({method,seconds,chatSeconds})),
    swiftRoute:d.swift?.route,fundingWindow:d.directFunding.fundingWindow,autoSaleLimitSats:d.directFunding.autoPairSellerMaxSats,
    duration:d.publicDuration,draftExpiresAt:d.draftExpiresAt,fundingDeadline:d.fundingDeadline,paymentReadyAt:d.paymentReadyAt,
    deadline:d.deadline,chatDeadline:chatDeadline(d),escrowExpiresAt:d.escrowExpiresAt,statementDeadline:d.statementDeadline,
    statementSubmitted:d.dispute?!!d.evidence?.[actor]:undefined,
    rulingSats:award&&{buyer:String(award.buyer),seller:String(award.seller),arbiter:String(award.arbiter)},
  };
}

export function signing(review:TradeReview){
  const plan=tradeSigningDiagram(review);
  const early=review.earlyReturn;
  return {
    effect:plan?.effect,note:plan?.note,buyerPayoutSats:review.buyerPayout?.toString(),
    lockSats:review.funding?String(review.amount):undefined,feeSats:review.funding?String(review.fee):undefined,
    penaltySats:early?.kind==="voluntary"?String(early.penalty):undefined,
    compensationSats:early?.kind==="closure"?String(early.compensation):undefined,
    compensationUnlockAt:early?.kind==="closure"?early.unlockAt:undefined,
    returnSats:early?.ownReturn.toString(),
    inputs:plan?.inputs.map(({label,amount})=>({label,sats:amount})),
    outputs:plan?.outputs.map(({label,amount,detail})=>({label,sats:amount,detail})),
  };
}
