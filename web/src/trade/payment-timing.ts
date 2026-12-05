import targetHolidays from "../../../server/internal/market/payment_calendar.json" with {type:"json"};

export type SWIFTProfile = import("../api.gen").components["schemas"]["SWIFTProfile"];

export const ESCROW_RESERVE = 102 * 3600;
const DAY = 86_400;
const MAX_SEPA = 6 * DAY;
const localDate = new Intl.DateTimeFormat("en-CA", {timeZone:"Europe/Brussels", year:"numeric", month:"2-digit", day:"2-digit"});
const localHour = new Intl.DateTimeFormat("en-GB", {timeZone:"Europe/Brussels", hour:"numeric",hourCycle:"h23"});

export function methodAvailable(method:string, currency:string, profiles:readonly SWIFTProfile[] = []) {
  if(method==="sepa" || method==="sepa-instant") return currency==="EUR";
  return method!=="swift" || profiles.some(profile=>profile.currency===currency);
}

export function paymentWindowCap(method:string, window:number, swift?:SWIFTProfile, instantWindow?:number) {
  if(method === "sepa-instant" && instantWindow) return instantWindow;
  if(method === "sepa") return MAX_SEPA;
  if(method === "swift" && swift) return swift.hours * 3600;
  return window;
}

export function coverageWindow(methods:readonly string[], window:number, swift?:SWIFTProfile, instantWindow?:number, reserve=ESCROW_RESERVE) {
  return Math.max(0,...methods.map(method=>paymentWindowCap(method,window,swift,instantWindow))) + reserve;
}

export function paymentWindowLabel(method:string, fixed:string, swift?:SWIFTProfile, instantWindow?:number) {
  if(method==="sepa-instant" && instantWindow) return instantWindow===14_400?"4 hours · instant chat":"24 hours";
  if(method === "sepa") return "2 banking days";
  if(method === "swift" && swift) return `${swift.hours % 24 === 0 ? `${swift.hours / 24} days` : `${swift.hours} hours`} · ${swift.route}`;
  return fixed;
}

export function paymentTiming(method:string, window:number, readyAt:number) {
  if(method !== "sepa") return {deadline:readyAt+paymentWindowCap(method,window),sendBy:0};
  const [year,month,day]=localDate.format(new Date(readyAt*1000)).split("-").map(Number);
  if(year<2025||year>2029)throw new Error("Regular SEPA is unavailable for this funding date.");
  let sendBy=0;
  for(let offset=1;offset<=7;offset++){
    const date=new Date(Date.UTC(year,month-1,day+offset,12));
    if(date.getUTCFullYear()<2025||date.getUTCFullYear()>2029) break;
    const key=date.toISOString().slice(0,10);
    if(date.getUTCDay()===0||date.getUTCDay()===6||
      ["01-01","05-01","12-25","12-26"].includes(key.slice(5))||targetHolidays.includes(key)) continue;
    const noon=date.getTime()/1000+(12-Number(localHour.format(date)))*3600;
    if(!sendBy) {sendBy=noon-3*3600;continue;}
    const deadline=noon+6*3600;
    if(deadline-readyAt<=MAX_SEPA) return {deadline,sendBy};
    break;
  }
  throw new Error("Regular SEPA is unavailable for this funding date.");
}

// For each possible Brussels date, the earliest readiness has the longest elapsed window.
export function checkFundingDates(from:number, until:number) {
  for(let at=from; at<=until;){
    paymentTiming("sepa",0,at);
    const [year,month,day]=localDate.format(new Date(at*1000)).split("-").map(Number);
    const utcMidnight=new Date(Date.UTC(year,month-1,day+1));
    at=utcMidnight.getTime()/1000-Number(localHour.format(utcMidnight))*3600;
  }
}
