import {
  currencyMinor,minorText,parsePremium,paymentMethods,satsForFiat,trimContractDescription,
  validContractDescription,validPaymentMethods,type ExchangeRate,type OfferTerms,
} from "./catalog";
import {allowed,listingPolicyIssue,type OfferTimingPolicy} from "./offer-limits";
import {makerFundingPolicy,methodAvailable,offerPaymentSchedule} from "./payment-timing";
import {DEFAULT_ECONOMICS,tradeRange} from "./terms";

// The picker and CLI advertise catalog IDs. A chosen custom method keeps its
// complete name through scheduling and signing.
export function availableOfferMethods(policy:OfferTimingPolicy,currency?:string) {
  const windows=new Set(policy.paymentWindows.map(rule=>rule.method));
  return new Set(paymentMethods.map(m=>m.id).filter(id=>windows.has(id)&&allowed(policy.offerLimits.methods,id)&&
    (!currency||methodAvailable(id,currency,policy.swiftProfiles))));
}

type Selection={
  currency:string;
  methods:readonly string[];
  description?:string;
  preferences?:{publicDuration?:number;fundingWindow?:number;secondsByMethod?:Record<string,number>};
};

type DraftInput={
  role:OfferTerms["role"];
  appearance:string;
  rate:ExchangeRate;
  amount:string;
  minimum?:string;
  premium?:string;
  publicDuration?:number;
  fundingWindow?:number;
};

export type DraftTerms=OfferTerms & {premiumBps:number};

// The wizard needs the available controls before it has a rate and amounts.
// Reconcile saved timing preferences with the current policy, but never replace
// an explicit value supplied when building the terms.
export function offerDraft(policy:OfferTimingPolicy,{currency,methods,description="",preferences={}}:Selection) {
  const {offerLimits:limits,swiftProfiles}=policy;
  const defaultPremiumBps=Math.min(limits.maxPremiumBps,Math.max(0,limits.minPremiumBps));
  const fixedPremium=limits.minPremiumBps===limits.maxPremiumBps;
  const publicDuration=Math.min(limits.maxListing,Math.max(limits.minListing,preferences.publicDuration??limits.defaultListing));
  const funding=makerFundingPolicy(methods,policy);
  const fundingWindow=preferences.fundingWindow!==undefined&&funding?.choices.includes(preferences.fundingWindow)
    ?preferences.fundingWindow:funding?.default;
  const swift=methods.includes("swift")?swiftProfiles?.find(profile=>profile.currency===currency):undefined;
  const {groups,paymentOptions}=offerPaymentSchedule(methods,preferences.secondsByMethod??{},policy.paymentWindows,swift);
  const contractDescription=trimContractDescription(description);
  const descriptionValid=validContractDescription(contractDescription);

  function terms(input:DraftInput):DraftTerms {
    const {role,appearance,rate}=input;
    const premiumBps=input.premium===undefined?defaultPremiumBps:parsePremium(input.premium);
    const duration=input.publicDuration??publicDuration,fundingSeconds=input.fundingWindow??fundingWindow;
    const issue=listingPolicyIssue(limits,currency,methods,premiumBps,duration);
    if(issue)throw new Error(issue);
    if(!methods.length)throw new Error("Choose at least one payment method.");
    if(!validPaymentMethods(methods)||methods.some(id=>!methodAvailable(id,currency,swiftProfiles)))
      throw new Error("Choose payment methods available for this currency.");
    if(!fundingSeconds||!funding?.choices.includes(fundingSeconds)||paymentOptions.length!==methods.length)
      throw new Error("Choose supported payment and funding windows.");
    if(rate.currency!==currency)throw new Error("The currency changed. Review the offer again.");
    if(input.minimum!==undefined&&!input.minimum.trim())throw new Error("Enter the minimum amount.");
    if(!input.amount.trim())throw new Error(input.minimum===undefined?"Enter an amount.":"Enter the maximum amount.");
    const fiat=currencyMinor(input.amount,currency);
    const minimumFiat=input.minimum===undefined?fiat:currencyMinor(input.minimum,currency);
    if(BigInt(fiat)>BigInt(limits.maxFiatMinor))throw new Error(`Enter up to ${minorText(String(limits.maxFiatMinor),currency)} ${currency}.`);
    if(BigInt(minimumFiat)>BigInt(fiat))throw new Error("In an amount range, the minimum must not exceed the maximum.");
    const minimum=satsForFiat(minimumFiat,rate,premiumBps),principal=satsForFiat(fiat,rate,premiumBps);
    const economics=policy.economics??DEFAULT_ECONOMICS;
    if(BigInt(minimum)<BigInt(economics.minSats)||BigInt(principal)>BigInt(economics.maxSats))
      throw new Error(`Choose an amount worth ${tradeRange(economics)} at your offer price.`);
    if(!descriptionValid)throw new Error("Enter a plain-text contract description of up to 1,000 characters.");
    return {role,appearance,rate,currency,fiat,minimumFiat,minimum,principal,premiumBps,contractDescription:contractDescription||undefined,
      paymentOptions,swift,publicDuration:duration,fundingWindow:fundingSeconds,reserve:policy.escrowReserve,economics:policy.economics};
  }

  return {defaultPremiumBps,fixedPremium,publicDuration,fundingWindow,fundingChoices:funding?.choices,
    groups,swift,descriptionLength:Array.from(contractDescription).length,descriptionValid,terms};
}
