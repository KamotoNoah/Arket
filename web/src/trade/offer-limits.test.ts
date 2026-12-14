import assert from "node:assert/strict";
import test from "node:test";
import {DEFAULT_OFFER_LIMITS, listingPolicyIssue, validListingDuration, validOfferLimits} from "./offer-limits";
import {validatePreset} from "./presets";
import {escrowCoverage} from "./terms";

const limits = {
  ...DEFAULT_OFFER_LIMITS, minListing: 900, defaultListing: 3600, maxListing: 172800,
  currencies: ["EUR"], methods: ["wise"], maxMethods: 1, minPremiumBps: -225, maxPremiumBps: 350,
};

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

test("saved listings stay readable across changed timing policies", () => {
  for(const seconds of [60,900,172800,604800]) {
    assert.ok(validListingDuration(seconds));
    const preset = validatePreset({id:"saved",name:"Saved",role:"buyer",currency:"EUR",methods:["wise"],
      publicDuration:seconds,range:false,minimum:"10",maximum:"",premiumBps:0,window:86400});
    assert.equal(preset.publicDuration,seconds);
  }
  for(const invalid of [0,59,61,604860]) assert.ok(!validListingDuration(invalid));
  const coverage=(seconds:number)=>escrowCoverage([{value:1000,expiresAt:new Date((3600+seconds)*1000)}],1000,3600,0,0,limits);
  assert.equal(coverage(899).longestListing,0);
  assert.equal(coverage(930).longestListing,900);
  assert.equal(coverage(200000).longestListing,172800);
});
