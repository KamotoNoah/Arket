import type {components} from "../api.gen";

export type OfferLimits = components["schemas"]["OfferLimits"];

// A coordinator predating offerLimits uses the original offer form.
export const DEFAULT_OFFER_LIMITS: OfferLimits = {
  currencies: [], methods: [], maxMethods: 4, maxFiatMinor: 1_000_000_000,
  minPremiumBps: -1000, maxPremiumBps: 5000,
  minListing: 10800, defaultListing: 86400, maxListing: 86400, draftLifetime: 1800,
};

export const allowed = (ids: readonly string[], id: string) => !ids.length || ids.includes(id);

// Verify saved terms against the protocol envelope. Current operator choices
// are only relevant to creating a new offer or applying a template.
export function validListingDuration(seconds: number) {
  return Number.isSafeInteger(seconds) && seconds >= 60 && seconds <= 7 * 86400 && seconds % 60 === 0;
}

export function validOfferLimits(l: OfferLimits = DEFAULT_OFFER_LIMITS) {
  return !!l && [l.minListing, l.maxListing, l.defaultListing, l.draftLifetime].every(validListingDuration) &&
    l.minListing <= l.defaultListing && l.defaultListing <= l.maxListing && l.draftLifetime <= 86400 &&
    [l.minPremiumBps, l.maxPremiumBps, l.maxMethods, l.maxFiatMinor].every(Number.isSafeInteger) &&
    l.minPremiumBps >= -9999 && l.minPremiumBps <= l.maxPremiumBps && l.maxPremiumBps <= 99900 &&
    l.maxMethods >= 1 && l.maxMethods <= 4 && l.maxFiatMinor >= 1 && l.maxFiatMinor <= 1_000_000_000 &&
    [l.currencies, l.methods].every(ids => Array.isArray(ids) && ids.every(id => typeof id === "string"));
}

export function listingPolicyIssue(l: OfferLimits, currency: string, methods: readonly string[], premiumBps: number, seconds: number) {
  if (!allowed(l.currencies, currency)) return "Choose a currency available for new offers.";
  if (methods.length > l.maxMethods || methods.some(m => !allowed(l.methods, m))) return "Choose payment methods available for new offers.";
  if (premiumBps < l.minPremiumBps || premiumBps > l.maxPremiumBps) return `Enter a premium from ${premiumRange(l)}.`;
  if (!validListingDuration(seconds) || seconds < l.minListing || seconds > l.maxListing)
    return "Choose a listing duration within the current limits.";
}

export function premiumRange(l: OfferLimits) {
  const percent = (bps: number) => String(bps / 100).replace("-", "−") + "%";
  return `${percent(l.minPremiumBps)} to ${percent(l.maxPremiumBps)}`;
}
