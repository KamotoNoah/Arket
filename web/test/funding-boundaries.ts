// Executed once by the Go parity test. The Go coordinator independently checks
// each decision and the exact distribution the wallet would show for it.
import assert from "node:assert/strict";
import {quotedOfferRange} from "../src/trade/catalog";
import {details, makerTimeoutSplit, payoutAmounts, selectTradeAmount} from "../src/trade/model";
import {ESCROW_RESERVE} from "../src/trade/payment-timing";
import {labOfferPolicy} from "../src/dev/offer-policy";
import {contributionCoverage} from "../src/wallet/contribution-coverage";
import {tradeCryptoFixture} from "./trade-fixture";

export async function fundingBoundaries() {
  const fixture = await tradeCryptoFixture();
  try {
    const base = details(fixture.trade);
    // At the publication price each USD minor unit corresponds to one sat.
    const published = {...base.rate, currency:"USD", rate:"1000000"};
    const quotes = [];
    for (const role of ["buyer", "seller"] as const) {
      for (const maximum of [22000, 100000, 5000000]) {
        const minimum = 22000, bond = Math.ceil(maximum / 20);
        const d = {...base, outcome:undefined, rate:published, acceptedRate:undefined, minimumFiat:String(minimum)};
        const trade = {...fixture.trade, maker_role:role, principal_sats:String(maximum), fiat_minor:String(maximum),
          fiat_currency:"USD", minimum_sats:String(minimum), maximum_sats:String(maximum), maximum_fiat_minor:String(maximum),
          maker_bond_sats:String(bond), taker_bond_sats:String(bond), maker_fee_sats:String(Math.ceil(maximum/200)),
          taker_fee_sats:String(Math.ceil(maximum/100)), details:JSON.stringify(d)};
        for (const rate of ["100000", "999999.99", "1000000", "1000001", "1250000"]) {
          const accepted = {...published, rate};
          const range = quotedOfferRange(String(minimum),String(maximum),accepted,0,String(bond),role==="seller");
          const points = new Set<number>();
          for (const center of [minimum, maximum, maximum-6600, 93400, Number(range?.minimum), Number(range?.maximum)]) {
            if (Number.isFinite(center)) for (const delta of [-1,0,1]) points.add(center+delta);
          }
          for (const point of points) {
            const amount=String(point);
            const advertised=!!range && point>=Number(range.minimum) && point<=Number(range.maximum);
            const input={role,maximum,rate,amount};
            if (!advertised) {
              assert.throws(()=>selectTradeAmount(trade,amount,accepted),JSON.stringify(input));
              quotes.push(input);
              continue;
            }
            const selected=selectTradeAmount(trade,amount,accepted);
            const outputs=payoutAmounts(selected).map(row=>Number(row.amount));
            const principal=Number(selected.principal_sats), takerBond=Number(selected.taker_bond_sats);
            assert.deepEqual(outputs.reduce((sum,value)=>sum+value,0), principal+bond+takerBond);
            assert.ok(outputs.every(value=>value>=330));
            const {compensation,platformFee}=makerTimeoutSplit(selected);
            const change=bond-Number(compensation+platformFee);
            assert.ok(change===0 || change>=330);
            assert.ok(compensation>=330n && platformFee>=330n);
            quotes.push({...input, principal, outputs, split:[Number(compensation), Number(platformFee), change]});
          }
        }
      }
    }
    const coverage=[];
    const now=1800000000, window=6*3600, listed=12*3600, funding=9000;
    const terms={...base, publicDuration:listed, latestMatchAt:now+listed, directFunding:{fundingWindow:funding},paymentMethod:"wise",
      paymentOptions:[{method:"wise",class:"instant" as const,seconds:window}],
      reserve:ESCROW_RESERVE,draftExpiresAt:now+60,publicUntil:now+60};
    for (const action of ["take","publish"] as const) {
      assert.throws(()=>contributionCoverage(terms,window+1,action,1100,labOfferPolicy),/payment window/);
      const assess=contributionCoverage(terms,window,action,1100,labOfferPolicy);
      const threshold=now+window+ESCROW_RESERVE+funding+(action==="publish"?listed:0);
      for (const delta of [-1,0,1]) {
        const expiry=threshold+delta, coin={txid:"01".repeat(32),vout:0,value:1100,expiresAt:new Date(expiry*1000)};
        if (delta<0) assert.throws(()=>assess([coin],now*1000,false));
        else assert.deepEqual(assess([coin],now*1000,false),{coins:[coin]});
        coverage.push({action,now,window,listed,funding,expiry,accepted:delta>=0});
      }
    }
    return {quotes,coverage};
  } finally { fixture.close(); }
}
