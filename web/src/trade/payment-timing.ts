import {TradeValidationError} from "../protocol";
import {paymentPolicyID} from "./payment-id";

export type PaymentOption={method:string;class:"instant"|"regular"|"slow";seconds:number;chatSeconds?:number};

export type SWIFTProfile = import("../api.gen").components["schemas"]["SWIFTProfile"];

type NetworkPolicy = import("../api.gen").components["schemas"]["WalletNetwork"];
// The coordinator advertises one window for all custom names. Only lookups
// use this category. The signed option and its timer preference keep the name.
export function paymentWindowPolicy(method:string, policies:NetworkPolicy["paymentWindows"]) {
  if(method==="custom")return;
  const id=paymentPolicyID(method);
  return policies.find(rule=>rule.method===id);
}

export function makerFundingPolicy(methods:readonly string[], policy?:Pick<NetworkPolicy,"paymentWindows"|"fundingWindows">) {
  if (!policy || !methods.length) return;
  const classes=methods.map(id=>paymentWindowPolicy(id,policy.paymentWindows)?.class);
  if (classes.includes(undefined)) return;
  // One shared clock starts at match. The fastest category governs mixed offers.
  if(classes.includes("instant"))return policy.fundingWindows.instant;
  return classes.includes("regular")?policy.fundingWindows.regular:policy.fundingWindows.slow;
}

// A template carries preferences. Only current market rules can supply a
// class, chat duration or SWIFT clock. Groups share a picker, not a sort order.
export function offerPaymentSchedule(methods:readonly string[], preferences:Record<string,number>, policies:NetworkPolicy["paymentWindows"]=[], swift?:SWIFTProfile) {
  const groups=new Map<string,{methods:string[];min:number;max:number;default:number;seconds:number;chatSeconds?:number}>();
  const selected=methods.flatMap(method=>{
    const rule=paymentWindowPolicy(method,policies);
    if(!rule||method==="swift"&&!swift)return [];
    const fixed=method==="swift"&&swift?swift.hours*3600:undefined;
    const min=fixed??rule.min,max=fixed??rule.ceil,normal=fixed??rule.default;
    const category=method==="sepa"||method==="swift"?method:rule.class;
    const key=[category,min,max,normal,rule.chatSeconds].join("/");
    const group=groups.get(key)??{methods:[],min,max,default:normal,seconds:normal,chatSeconds:rule.chatSeconds};
    group.methods.push(method);
    groups.set(key,group);
    return [{method,speed:rule.class,group}];
  });
  for(const group of groups.values()){
    const chosen=group.methods.map(id=>preferences[id]).filter(n=>n>=group.min&&n<=group.max&&Number.isInteger(n/3600));
    if(chosen.length)group.seconds=Math.max(...chosen);
  }
  const paymentOptions=selected.flatMap(({method,speed,group:{seconds,chatSeconds,min,max}})=>
    seconds>=min&&seconds<=max&&validPaymentDuration({method,seconds})?[{method,class:speed,seconds,chatSeconds}]:[]);
  return {groups,paymentOptions};
}

export const ESCROW_RESERVE = 102 * 3600;
export function validEscrowReserve(value:number) {
  return Number.isSafeInteger(value) && value>=ESCROW_RESERVE && value<=30*86400 && value%3600===0;
}

export function methodAvailable(method:string, currency:string, profiles:readonly SWIFTProfile[] = []) {
  if(method==="cash")return false;
  if(method==="sepa" || method==="sepa-instant") return currency==="EUR";
  return method!=="swift" || profiles.some(profile=>profile.currency===currency);
}

export function validPaymentDuration({method,seconds}:Pick<PaymentOption,"method"|"seconds">){
  const minimum=method==="sepa"?48:method==="swift"?24:4;
  return Number.isSafeInteger(seconds)&&seconds%3600===0&&seconds>=minimum*3600&&seconds<=168*3600;
}

export function selectedPayment(terms:{paymentOptions:readonly PaymentOption[];paymentMethod:string}){
  const option=terms.paymentOptions.find(o=>o.method===terms.paymentMethod);
  if(!option)throw new TradeValidationError("The selected payment option is missing.");
  return option;
}

export function optionCoverage(option:PaymentOption) {
  return Math.max(option.seconds,option.chatSeconds??0);
}

export function coverageWindow(options:readonly PaymentOption[], reserve:number) {
  return Math.max(0,...options.map(optionCoverage)) + reserve;
}

// Chat uses the same signed readiness time. A missing override follows the
// payment deadline.
export function chatDeadline(terms:{paymentOptions?:readonly PaymentOption[];paymentMethod?:string;paymentReadyAt?:number;deadline?:number}) {
  const duration=terms.paymentOptions?.find(option=>option.method===terms.paymentMethod)?.chatSeconds;
  return duration&&terms.paymentReadyAt?terms.paymentReadyAt+duration:terms.deadline;
}
