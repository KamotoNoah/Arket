export type PaymentOption={method:string;class:"instant"|"regular"|"slow";seconds:number;chatSeconds?:number};

export type SWIFTProfile = import("../api.gen").components["schemas"]["SWIFTProfile"];

type NetworkPolicy = import("../api.gen").components["schemas"]["WalletNetwork"];
export function makerFundingPolicy(methods:readonly string[], policy?:Pick<NetworkPolicy,"paymentWindows"|"fundingWindows">) {
  if (!policy?.fundingWindows) return;
  const classes=methods.map(id=>policy.paymentWindows?.find(method=>method.method===id)?.class);
  // One shared clock starts at match. The fastest category governs mixed offers.
  if(classes.includes("instant"))return policy.fundingWindows.instant;
  if(classes.length&&classes.every(speed=>speed==="slow")&&policy.fundingWindows.slow)return policy.fundingWindows.slow;
  return policy.fundingWindows.other;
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

export function optionCoverage(option:PaymentOption) {
  return Math.max(option.seconds,option.chatSeconds??0);
}

export function coverageWindow(options:readonly PaymentOption[], reserve=ESCROW_RESERVE) {
  return Math.max(0,...options.map(optionCoverage)) + reserve;
}

export function paymentTiming(method:string, window:number, readyAt:number) {
  return {deadline:readyAt+paymentWindowCap(method,window),sendBy:0};
}

// Chat uses the same signed readiness time. A missing override follows the
// payment deadline, including trades created before independent chat windows.
export function chatDeadline(terms:{paymentOptions?:readonly PaymentOption[];paymentMethod?:string;paymentReadyAt?:number;deadline?:number}) {
  const duration=terms.paymentOptions?.find(option=>option.method===terms.paymentMethod)?.chatSeconds;
  return duration&&terms.paymentReadyAt?terms.paymentReadyAt+duration:terms.deadline;
}
