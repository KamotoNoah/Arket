import assert from "node:assert/strict";
import test from "node:test";
import {labOfferPolicy} from "../dev/offer-policy";
import {offerDraft} from "./offer-draft";
import {DEFAULT_ECONOMICS} from "./terms";

const selection={currency:"EUR",methods:["wise"]};
const input={role:"seller" as const,appearance:"sample",amount:"100",
  rate:{currency:"EUR",rate:"100000",source:"market" as const,as_of:"2026-12-19T00:00:00Z",signature:""}};

test("only an omitted premium defaults to the allowed value closest to zero",()=>{
  for(const [minPremiumBps,maxPremiumBps,expected] of [[-100,100,0],[-500,-125,-125],[250,500,250],[250,250,250]]){
    const offerLimits={...labOfferPolicy.offerLimits,minPremiumBps,maxPremiumBps};
    const draft=offerDraft({...labOfferPolicy,offerLimits},selection);
    assert.equal(draft.fixedPremium,minPremiumBps===maxPremiumBps);
    assert.equal(draft.defaultPremiumBps,expected);
    const terms=draft.terms(input);
    assert.equal(terms.premiumBps,expected);
    assert.equal(terms.minimum,terms.principal);
    assert.equal(terms.minimumFiat,terms.fiat);
    assert.equal(terms.autoPairSellerMaxSats,undefined);
    assert.equal(draft.terms({...input,premium:String(maxPremiumBps/100)}).premiumBps,maxPremiumBps);
    if(expected!==0)assert.throws(()=>draft.terms({...input,premium:"0"}),/premium/);
  }
});

test("review and draft apply current funding, payment, chat and SWIFT rules to timing preferences",()=>{
  const policy={...labOfferPolicy,escrowReserve:120*3600,
    paymentWindows:labOfferPolicy.paymentWindows.map(rule=>rule.method==="custom"?{...rule,chatSeconds:43200}:rule)};
  const name="custom:First, Last";
  const draft=offerDraft(policy,{currency:"EUR",methods:[name,"swift","wise"],
    preferences:{publicDuration:604800,fundingWindow:28800,secondsByMethod:{[name]:108000,swift:86400,wise:43200}}});
  const terms=draft.terms(input);
  assert.equal(terms.publicDuration,policy.offerLimits.maxListing);
  assert.equal(terms.fundingWindow,policy.fundingWindows.instant.default);
  assert.equal(terms.fundingWindow,draft.fundingWindow);
  assert.equal(terms.publicDuration,draft.publicDuration);
  assert.equal(terms.reserve,policy.escrowReserve);
  assert.deepEqual(terms.swift,policy.swiftProfiles?.[0]);
  assert.deepEqual(terms.paymentOptions,[
    {method:name,class:"regular",seconds:108000,chatSeconds:43200},
    {method:"swift",class:"regular",seconds:259200,chatSeconds:undefined},
    {method:"wise",class:"instant",seconds:43200,chatSeconds:undefined},
  ]);
  assert.deepEqual([...draft.groups.values()].map(g=>g.seconds),terms.paymentOptions.map(p=>p.seconds));
  const chosen=draft.terms({...input,publicDuration:10800,fundingWindow:7200});
  assert.equal(chosen.publicDuration,10800);
  assert.equal(chosen.fundingWindow,7200);
  assert.throws(()=>draft.terms({...input,publicDuration:604800}),/duration/);
  assert.throws(()=>draft.terms({...input,fundingWindow:28800}),/windows/);
});

test("the reviewed description and signed text use the same normalization and Unicode limit",()=>{
  const prepare=(description:string)=>offerDraft(labOfferPolicy,{...selection,description});
  const text="𠮷".repeat(1000),draft=prepare(" \t"+text+"\n");
  assert.equal(draft.descriptionLength,1000);
  assert.equal(draft.descriptionValid,true);
  assert.equal(draft.terms(input).contractDescription,text);
  assert.equal(prepare(" \t\n").terms(input).contractDescription,undefined);
  for(const value of [text+"a","a\rb","a\0b","\ud800"]){
    const invalid=prepare(value);
    assert.equal(invalid.descriptionValid,false);
    assert.throws(()=>invalid.terms(input),/description/);
  }
});

test("range checks bind currency and fiat limits to both endpoints at the adjusted rate",()=>{
  const economics={...DEFAULT_ECONOMICS,minSats:50000,maxSats:100000};
  const policy={...labOfferPolicy,economics,offerLimits:{...labOfferPolicy.offerLimits,maxFiatMinor:11000}};
  const draft=offerDraft(policy,selection);
  const range={...input,minimum:"51.25",amount:"102.50",premium:"2.50"};
  const terms=draft.terms(range);
  assert.deepEqual(terms.economics,economics);
  assert.deepEqual([terms.minimum,terms.principal],["50000","100000"]);
  assert.throws(()=>draft.terms({...range,minimum:"51.24"}),/50,000–100,000 sats/);
  assert.throws(()=>draft.terms({...range,amount:"102.51"}),/50,000–100,000 sats/);
  assert.throws(()=>draft.terms({...range,amount:"110.01"}),/110.00 EUR/);
  assert.throws(()=>draft.terms({...range,rate:{...input.rate,currency:"USD"}}),/currency/);
});
