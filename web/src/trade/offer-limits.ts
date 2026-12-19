import type {components} from "../api.gen";
import {paymentPolicyID} from "./payment-id";
import {validEconomics,validFundingWindow} from "./terms";
import {validEscrowReserve} from "./payment-timing";

export type OfferTimingPolicy = Pick<components["schemas"]["WalletNetwork"],
  "offerLimits"|"economics"|"escrowReserve"|"swiftProfiles"|"fundingWindows"|"paymentWindows">;

// An incomplete market policy blocks new offers without preventing wallet access.
export function offerPolicy({offerLimits,economics,escrowReserve,swiftProfiles,fundingWindows,paymentWindows}:OfferTimingPolicy):OfferTimingPolicy|undefined {
  if (!validOfferLimits(offerLimits) || !validEconomics(economics) || !Array.isArray(paymentWindows) ||
      !validEscrowReserve(escrowReserve)) return;
  for (const speed of ["instant","regular","slow"] as const) {
    const menu=fundingWindows?.[speed];
    if (!Array.isArray(menu?.choices) || !menu.choices.includes(menu.default) || !menu.choices.every(validFundingWindow)) return;
  }
  return {offerLimits,economics,escrowReserve,swiftProfiles,fundingWindows,paymentWindows};
}

export type OfferLimits = components["schemas"]["OfferLimits"];

export const allowed = (ids: readonly string[], id: string) => !ids.length || ids.includes(id);

// Verify saved terms against the protocol envelope. Current operator choices
// are only relevant to creating a new offer or applying a template.
export function validListingDuration(seconds: number) {
  return Number.isSafeInteger(seconds) && seconds >= 60 && seconds <= 7 * 86400 && seconds % 60 === 0;
}

export function validOfferLimits(l: OfferLimits) {
  return !!l && [l.minListing, l.maxListing, l.defaultListing, l.draftLifetime].every(validListingDuration) &&
    l.minListing <= l.defaultListing && l.defaultListing <= l.maxListing && l.draftLifetime <= 86400 &&
    [l.minPremiumBps, l.maxPremiumBps, l.maxMethods, l.maxFiatMinor].every(Number.isSafeInteger) &&
    l.minPremiumBps >= -9999 && l.minPremiumBps <= l.maxPremiumBps && l.maxPremiumBps <= 99900 &&
    l.maxMethods >= 1 && l.maxMethods <= 4 && l.maxFiatMinor >= 1 && l.maxFiatMinor <= 1_000_000_000 &&
    [l.currencies, l.methods].every(ids => Array.isArray(ids) && ids.every(id => typeof id === "string"));
}

export function listingPolicyIssue(l: OfferLimits, currency: string, methods: readonly string[], premiumBps: number, seconds: number) {
  if (!allowed(l.currencies, currency)) return "Choose a currency available for new offers.";
  if (methods.length > l.maxMethods || methods.some(m => m==="custom" || !allowed(l.methods, paymentPolicyID(m))))
    return "Choose payment methods available for new offers.";
  if (premiumBps < l.minPremiumBps || premiumBps > l.maxPremiumBps) return `Enter a premium from ${premiumRange(l)}.`;
  if (!validListingDuration(seconds) || seconds < l.minListing || seconds > l.maxListing)
    return "Choose a listing duration within the current limits.";
}

export function premiumRange(l: OfferLimits) {
  const percent = (bps: number) => String(bps / 100).replace("-", "−") + "%";
  return `${percent(l.minPremiumBps)} to ${percent(l.maxPremiumBps)}`;
}
