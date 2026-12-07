export type PaymentOption={method:string;class:"instant"|"regular"|"slow";seconds:number};

export type SWIFTProfile = import("../api.gen").components["schemas"]["SWIFTProfile"];

type NetworkPolicy = import("../api.gen").components["schemas"]["WalletNetwork"];
export function makerFundingPolicy(methods:readonly string[], policy?:Pick<NetworkPolicy,"paymentWindows"|"fundingWindows">) {
  if (!policy?.fundingWindows) return;
  const instant = methods.some(id => policy.paymentWindows?.some(method => method.method === id && method.class === "instant"));
  return instant ? policy.fundingWindows.instant : policy.fundingWindows.other;
}

export const ESCROW_RESERVE = 102 * 3600;
export function methodAvailable(method:string, currency:string, profiles:readonly SWIFTProfile[] = []) {
  if(method==="sepa" || method==="sepa-instant") return currency==="EUR";
  return method!=="swift" || profiles.some(profile=>profile.currency===currency);
}

export function paymentWindowCap(method:string, window:number, swift?:SWIFTProfile) {
  if(method === "sepa") return Math.max(window,48*3600);
  if(method === "swift" && swift) return swift.hours * 3600;
  return window;
}

export function coverageWindow(options:readonly PaymentOption[], reserve=ESCROW_RESERVE) {
  return Math.max(0,...options.map(option=>option.seconds)) + reserve;
}

export function paymentTiming(method:string, window:number, readyAt:number) {
  return {deadline:readyAt+paymentWindowCap(method,window),sendBy:0};
}
