import type {Trade} from "../web/src/protocol";
import type {WalletState} from "../web/src/wallet/types";
import {details,roleOf,earlyReturnSummary,escrowRenewalPolicy,rulingSigner,rulingUsesBitcoin,type TradeDetails} from "../web/src/trade/model";
import {estimatedTrade} from "../web/src/trade/view";
import {currencyInfo,minorText,type ExchangeRate,type OfferTerms} from "../web/src/trade/catalog";
import {availableOfferMethods,offerDraft} from "../web/src/trade/offer-draft";
import type {AvailabilityState} from "../web/src/trade/offer-actions";
import {tradeGuidance} from "../web/src/trade/trade-guidance";
import {paymentConflict} from "../web/src/trade/lifecycle";
import {allowed,type OfferTimingPolicy} from "../web/src/trade/offer-limits";
import {allocateContributions,automaticPairingLimit,spendableSaleSats} from "../web/src/trade/terms";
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
export function takeRecoveries(state:WalletState){
  if(state.status!=="unlocked"||!state.sessionActor)return;
  const takes=Object.values(state.tradeFeedback??{}).flatMap(({id,takeRecovery})=>takeRecovery?[{id,takeRecovery}]:[]);
  return takes.length?takes:undefined;
}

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
function guidance(t:Trade,d:TradeDetails,actor:string,now:number,availability?:AvailabilityState,conflicts?:Record<string,string>) {
  const actions:string[]=[];
  const funding=fundingReviewState(t,actor,{terms:d,now,availability});
  const {action,offer,offerAvailable}=funding;
  const guide=tradeGuidance(t,actor,d,now,funding);
  const {role,closed,primary,chat,chatClosesAt}=guide;
  if(!role)return {actions:offerAvailable?["offer.take"]:[],chatDeadline:chatClosesAt};
  let next:string|undefined;
  if(action==="publish"){
    actions.push("offer.publish");
    next="Review and publish the draft to lock your deposit.";
  }
  if(offer.discard)actions.push("offer.discard");
  if(offer.change){
    actions.push("offer."+offer.change);
    if(availability?.unknown)next=`Run offer ${offer.change} to check the saved result.`;
    else if(offer.change==="pause"&&t.maker_role==="seller"&&d.offlinePairing)
      next="If you published with just the deposit, keep this wallet unlocked after topping up. If the sale is unfunded at match, run trade lock before the deadline.";
  }
  if(offer.renew&&!offer.renew.disabled)actions.push("offer.renew");
  if(offer.withdraw&&!offer.withdraw.disabled)actions.push("offer.withdraw");
  switch(guide.next){
    case "lock":
      actions.push("trade.lock");
      next=guide.lockReason
        ?`${guide.lockReason} Review trade lock before the funding deadline.`
        :"Fund the sale before the maker deadline. Then run trade sync to check escrow.";
      break;
    case "recover":
      actions.push("trade.close-funding");
      next="Maker funding timed out. Recover your locked contribution.";
      break;
    case "check-funding":
    case "check-overdue-funding":
      next="Run trade sync to check the saved funding attempt. Do not pay yet.";
      break;
    case "wait-maker":next="Wait for maker funding. Run trade sync to check again. Do not pay yet.";break;
    case "funding-ended":next="Funding window closed. Run trade sync to check settlement.";break;
    case "securing":
    case "secure":
    case "funding":
      next="Run trade sync to finish securing escrow and allow the buyer wallet to authorize payout. Do not pay yet.";
      break;
    case "await-payout":next="Run trade sync to check both escrow outputs and sign the payout before paying. Report any payment already sent.";break;
    case "await-release-approval":
      next=role==="buyer"?"Run trade sync to approve the payout. Your report stands. Do not pay again.":
        "The buyer reported payment. Check your account and wait for payout approval.";
      break;
    case "share-instructions":next="Share payment instructions in chat and wait for the buyer to report payment.";break;
    case "wait-report":next="Chat is read-only. Wait for the buyer to report payment.";break;
    case "review-payment":next=paymentConflict(t,d,conflicts)??"Check the payment details in chat. Only report a payment after sending it.";break;
    case "payment-ended":
      next=role==="buyer"?"Payment window ended. Report only an already sent payment.":
        "Payment window ended. The buyer can still report a payment already sent.";
      break;
    case "report-stands":
    case "wait-release":
    case "check-receipt":
      next=role==="buyer"?"Wait for the seller to check receipt and release Bitcoin. Do not pay again.":
        "Check your own account for the full fiat payment before releasing Bitcoin.";
      break;
    case "missing-report":next="The buyer’s signed payment report is missing. Check trade show again.";break;
    case "updating-payment":
      next=role==="buyer"?"Escrow is updating. Run trade sync before paying. Report any payment already sent.":
        "Escrow is updating. Run trade sync and wait for the buyer’s payment report.";
      break;
    case "updating-release":
      next=role==="buyer"?"Escrow is updating. Your payment report still counts. Do not pay again.":
        "Escrow is updating. Run trade sync and confirm receipt before releasing Bitcoin.";
      break;
    case "updating-refund":next="Escrow is updating. You can decline now or run trade sync before agreeing to cancel.";break;
    case "await-cancellation":next="Wait for the other trader to respond or withdraw your cancellation request.";break;
    case "review-cancellation":next="The other trader asked to cancel. Agree only if no payment is owed.";break;
  }
  if(guide.cancelEarly)actions.push("trade.cancel-early");
  if(primary&&!primary.disabled)actions.push("trade."+primary.action);
  if(primary?.action==="refund")actions.push("trade.decline");
  if(t.state==="releasing")next="Check trade show for completion. Run trade sync if the release was interrupted.";
  if(!closed&&["adjudicating","withdrawing","refunding"].includes(t.state))
    next="Settlement is pending. Run trade sync to continue the saved operation.";
  if(t.state==="refunding"&&d.outcome==="refund")
    next=role==="seller"?"Run trade sync to finish returning both traders' funds.":
      "Wait for the seller to run trade sync and complete the refund.";
  if(t.state==="adjudicating"&&role!==d.executor)next="Waiting for the other trader to complete the approved payment.";
  if(guide.canCancel)actions.push("trade.cancel");
  const early=d.earlyCancellation;
  if(t.state==="refunding"&&early){
    if(early.makerTimeout&&actor===t.maker)next="The funding deadline passed. Check trade show for deposit settlement.";
    else if(early.returns[actor]?.swept){
      actions.push("trade.return-cancelled");
      next="Run trade return-cancelled to sign a batch return for your expired deposit.";
    }
    else if(early.returns[actor]?.automatic&&!early.returns[actor].observed)next="Arket is returning your contribution automatically.";
    else if(!early.makerTimeout&&early.consent.command.actor!==actor&&!early.returns[actor]&&earlyReturnSummary(t,actor,d)?.ownReturn){
      actions.push("trade.return-cancelled");
      next="Run trade return-cancelled to recover your locked funds.";
    }
  }
  if(chat)actions.push("trade.chat");
  if(t.state==="matched"||t.state==="funded"||t.state==="payment_sent")actions.push("trade.escrow");
  if(chat==="write"||chat==="queue")actions.push("trade.message");
  if(guide.dispute==="open")actions.push("trade.dispute");
  if(d.dispute){
    actions.push("trade.case");
    if(guide.caseOpen)actions.push("trade.reply");
    if(guide.canSubmitStatement)actions.push("trade.evidence");
    if(t.state==="disputed"&&d.ruling&&rulingSigner(t,role,d)&&!d.rulingSelection)actions.push("trade.accept-ruling");
    if(rulingUsesBitcoin(t,d))next="This dispute already uses unilateral exit. Continue in the full app.";
  }
  const renewal=escrowRenewalPolicy(t,d,actor);
  if(renewal.quiet||renewal.eligible)actions.push("trade.renew-escrow");
  if(!closed)actions.push("trade.sync");
  return {next,actions,chatDeadline:chatClosesAt};
}

export function room(t:Trade,actor="",now=Date.now(),availability?:AvailabilityState,conflicts?:Record<string,string>) {
  const d=details(t),award=d.allocation&&allocateContributions(t,d.allocation);
  const automatic=actor===t.maker?d.offlinePairing:undefined;
  return {...summary(t,actor,d),...guidance(t,d,actor,now,availability,conflicts),description:d.contractDescription,
    paymentOptions:d.paymentOptions.map(({method,seconds,chatSeconds})=>({method,seconds,chatSeconds})),
    swiftRoute:d.swift?.route,fundingWindow:d.directFunding.fundingWindow,
    automaticPairingAvailable:t.maker_role==="buyer"&&actor===t.maker&&!!automaticPairingLimit(t,d)||undefined,
    automaticFundingAvailable:t.maker_role==="seller"&&actor===t.maker&&!!automaticPairingLimit(t,d)||undefined,
    autoPairLimitSats:t.maker_role==="seller"?automatic?.limitSats??d.directFunding.autoPairSellerMaxSats:undefined,
    automaticPairing:t.maker_role==="buyer"&&automatic?(
      d.makerBondPaired?"paired":automatic.operation?"pairing":t.state==="listed"?"enabled":t.state==="paused"?"paused":"inactive"):undefined,
    automaticFunding:t.maker_role==="seller"&&automatic?(
      automatic.operation?(d.makerBondPaired?"funded":"securing"):
      d.makerBondPaired?"funded manually":t.state==="listed"?"enabled":t.state==="paused"?"paused":
      t.state==="matched"?"not funded":"inactive"):undefined,
    duration:d.publicDuration,draftExpiresAt:d.draftExpiresAt,fundingDeadline:d.fundingDeadline,paymentReadyAt:d.paymentReadyAt,
    deadline:d.deadline,escrowExpiresAt:d.escrowExpiresAt,statementDeadline:d.statementDeadline,
    statementSubmitted:d.dispute?!!d.evidence?.[actor]:undefined,
    rulingSats:award&&{buyer:String(award.buyer),seller:String(award.seller),arbiter:String(award.arbiter)},
  };
}

export function signing(review:TradeReview){
  if(review.paymentReport)return review.paymentReport;
  const {autoPairLimitSats}=review;
  const plan=tradeSigningDiagram(review,"outputs");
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
    ...(autoPairLimitSats==="0"?{automaticPairing:true,
      authorization:"Arket and the Ark provider can move only your deposit into escrow on match, even offline.",
      next:review.jointTerms?"Run trade sync to verify escrow and approve the payout before paying.":
        "Run trade sync before the funding deadline to verify escrow and approve the payout. Missing the deadline costs a deposit penalty."}:
    autoPairLimitSats&&{autoPairLimitSats,
      ...(review.deferSale&&{prepareAfterTopUp:true,requiredSats:String(review.automaticRequired),
        next:`After locking the deposit, you need ${spendableSaleSats(autoPairLimitSats)} sats available. Keep this wallet unlocked after topping up so it can prepare the sale once funds are available.`}),
      authorization:"Lock the deposit and let Arket and the Ark provider fund this sale on match, even offline, up to the limit. Release stays manual.",
      fallback:"Shared sats can fund one match. If the funds are not ready, already spent or the price exceeds your limit, use trade lock before the funding deadline. The usual deadline penalty also applies during outages."}),
  };
}
