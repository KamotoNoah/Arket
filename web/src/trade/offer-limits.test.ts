import assert from "node:assert/strict";
import test from "node:test";
import {labOfferPolicy} from "../dev/offer-policy";
import {offerPolicy, listingPolicyIssue, validListingDuration, validOfferLimits} from "./offer-limits";
import {validatePreset} from "./presets";
import {escrowCoverage} from "./terms";

const limits = {
  ...labOfferPolicy.offerLimits, minListing: 900, defaultListing: 3600, maxListing: 172800,
  currencies: ["EUR"], methods: ["wise"], maxMethods: 1, minPremiumBps: -225, maxPremiumBps: 350,
};

test("only complete market settings can supply a new offer",()=>{
  const policy={...labOfferPolicy,offerLimits:limits};
  assert.deepEqual(offerPolicy(policy)?.offerLimits,limits);
  for(const key of ["offerLimits","fundingWindows","paymentWindows","escrowReserve"]) {
    assert.equal(offerPolicy({...policy,[key]:undefined}),undefined);
  }
  for(const hours of [102,120,720]) {
    const escrowReserve=hours*3600;
    assert.equal(offerPolicy({...policy,escrowReserve})?.escrowReserve,escrowReserve);
  }
  for(const hours of [101,102.5,721]) {
    assert.equal(offerPolicy({...policy,escrowReserve:hours*3600}),undefined);
  }
  for(const speed of ["instant","regular","slow"]) {
    assert.equal(offerPolicy({...policy,fundingWindows:{...policy.fundingWindows,[speed]:undefined}}),undefined);
    assert.equal(offerPolicy({...policy,fundingWindows:{...policy.fundingWindows,[speed]:{choices:[7200],default:9000}}}),undefined);
  }
});

test("listing controls apply only to new offers and use inclusive boundaries", () => {
  assert.ok(validOfferLimits(limits));
  assert.equal(listingPolicyIssue(limits,"EUR",["wise"],-225,900), undefined);
  assert.equal(listingPolicyIssue(limits,"EUR",["wise"],350,172800), undefined);
  assert.match(listingPolicyIssue(limits,"EUR",["wise"],351,900)!, /−2.25% to 3.5%/);
  assert.ok(listingPolicyIssue(limits,"EUR",["wise"],0,840));
  assert.ok(listingPolicyIssue(limits,"USD",["wise"],0,900));
  assert.ok(listingPolicyIssue(limits,"EUR",["ach"],0,900));
  assert.ok(listingPolicyIssue(limits,"EUR",["wise","ach"],0,900));
  for(const invalid of [{minListing:901},{maxListing:60},{minPremiumBps:-10000},{draftLifetime:0},{maxMethods:5},{maxFiatMinor:0}])
    assert.equal(validOfferLimits({...limits,...invalid}), false);
});

test("an allowed custom category admits named options and counts each one",()=>{
  const choices=["custom:Local Pay","custom:送金"];
  const custom={...limits,methods:["custom"],maxMethods:2};
  assert.equal(listingPolicyIssue(custom,"EUR",choices,0,900),undefined);
  assert.ok(listingPolicyIssue({...custom,maxMethods:1},"EUR",choices,0,900));
  assert.ok(listingPolicyIssue(limits,"EUR",[choices[0]],0,900));
  for(const invalid of ["custom","custom:","custom:bad|name","wise"])
    assert.ok(listingPolicyIssue(custom,"EUR",[invalid],0,900));
});

test("saved listings stay readable across changed timing policies", () => {
  for(const seconds of [60,900,172800,604800]) {
    assert.ok(validListingDuration(seconds));
    const preset = validatePreset({id:"saved",name:"Saved",role:"buyer",currency:"EUR",paymentOptions:[{method:"wise",seconds:86400}],
      publicDuration:seconds,range:false,minimum:"10",maximum:"",premiumBps:0,fundingWindow:10800});
    assert.equal(preset.publicDuration,seconds);
  }
  for(const invalid of [0,59,61,604860]) assert.ok(!validListingDuration(invalid));
  const coverage=(seconds:number)=>escrowCoverage([{value:1000,expiresAt:new Date((3600+seconds)*1000)}],1000,3600,0,0,limits);
  assert.equal(coverage(899).longestListing,0);
  assert.equal(coverage(930).longestListing,900);
  assert.equal(coverage(200000).longestListing,172800);
});
