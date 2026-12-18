import {expect} from "@playwright/test";
import {test} from "./module-test";
import type {Scenario} from "./funding-review-browser";

test("funding reviews recheck eligibility before and after wallet preparation",async({page,moduleURL})=>{
  test.setTimeout(60_000);
  await page.goto(moduleURL);
  const check=(scenario:Scenario,expected:Record<string,unknown>)=>test.step(scenario,async()=>{
   const actual=await page.evaluate(async scenario=>{
    const {fundingReviewProbe}=await import(/* @vite-ignore */ "/test/"+"funding-review-browser.tsx");
    return fundingReviewProbe(scenario);
   },scenario);
   expect(actual).toMatchObject(expected);
  });
  await check("live",{calls:["publish"],preparations:1});
  await check("expired",{calls:[],preparations:0,expired:true,entry:false,confirm:false});
  await check("preparing",{calls:[],preparations:1,expired:true,entry:false,confirm:false});
  // The wall clock can cross the deadline before React runs a timer.
  await check("clock-entry",{calls:[],preparations:0,confirm:false});
  await check("clock",{calls:[],preparations:0});
  await check("clock-preparing",{calls:[],preparations:1});
  for(const scenario of ["return-open","return-seller","clock-return","return-preparing","clock-return-preparing","return-retry"] as const){
   const calls=scenario==="return-retry"?["cancel_early"]:[];
   const preparations=scenario==="return-open"||scenario==="return-seller"||scenario==="clock-return"?0:1;
   await check(scenario,{before:{calls,preparations},calls:[...calls,"closure"],preparations:preparations+1});
  }
  for(const changed of ["terms","session","actor","pending","removed"] as const)await check(changed,{calls:[],preparations:1});
  await check("match",{calls:["match"],preparations:1});
  const waiting="Your Bitcoin is locked. Waiting for the buyer’s wallet.";
  await check("late-pairing",{calls:["lock"],locking:"Locking your Bitcoin…",
    duringCommand:waiting,duringFeedback:waiting,reopened:waiting,release:true,stale:false});
  await check("pending-match",{calls:["match"],preparations:1,unavailable:false,entry:false,editable:false,
    amounts:expect.stringMatching(/\$80\.00 USD.*80,000 sats/),status:"Securing your trade…"});
  await check("reprice",{calls:[],preparations:1,reprice:true});
  await check("retry",{calls:["publish"],expired:true,entry:false,retry:false});
  await check("receive",{calls:[],receiving:false,confirm:true});
  await check("receive-expired",{calls:[],receiving:false,expired:true,confirm:false});
  await check("take-receive",{calls:[],preparations:0,receiving:false,review:true,confirm:true,reopened:false});
  for(const scenario of ["take-revision","take-terms","take-session","take-actor","take-hidden","take-unavailable","take-rate-error"] as const)
   await check(scenario,{calls:[],preparations:0,receiving:false,review:false,reopened:false});
  for(const scenario of ["take-shortfall","take-repriced"] as const)
   await check(scenario,{calls:[],preparations:0,receiving:false,review:false,shortfall:true,reopened:false});
  await check("reserved",{calls:[],expired:false,entry:false,confirm:false,checkedAgain:true});
});
