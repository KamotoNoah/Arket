import {paymentMethods} from "../trade/catalog";
import {ESCROW_RESERVE} from "../trade/payment-timing";
import type {OfferTimingPolicy} from "../trade/offer-limits";

const regular={choices:[7200,10800,14400,18000,21600,25200,28800],default:10800};
export const labOfferPolicy:OfferTimingPolicy={
  offerLimits:{
    currencies:[],methods:[],maxMethods:4,maxFiatMinor:1_000_000_000,
    minPremiumBps:-1000,maxPremiumBps:5000,
    minListing:10800,defaultListing:86400,maxListing:86400,draftLifetime:1800,
  },
  escrowReserve:ESCROW_RESERVE,
  swiftProfiles:[{currency:"EUR",route:"EUR wire",hours:72}],
  fundingWindows:{instant:{choices:[7200,9000,10800],default:9000},regular,slow:regular},
  paymentWindows:paymentMethods.map(method=>{
    const speed=method.class==="instant"?"instant":method.class==="slow"?"slow":"regular";
    const [min,normal,max]=speed==="instant"?[4,6,24]:speed==="slow"?[48,72,168]:method.id==="sepa"?[48,48,48]:[24,24,48];
    return {method:method.id,class:speed,min:min*3600,default:normal*3600,ceil:max*3600};
  }),
};
