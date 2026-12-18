import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {test} from "node:test";
import {POLICY,type Trade} from "../protocol";
import {fullySecuredMatch} from "./lifecycle";
import {canCancelEarly,canCloseMakerTimeout,type TradeDetails} from "./model";

type Case={name:string;actor:string;makerRole?:Trade["maker_role"];state?:Trade["state"];seconds:number;
 paired?:boolean;pending?:boolean;pairing?:boolean;changedDeadline?:boolean;missingConsent?:boolean;
 secured?:boolean;early?:boolean;makerTimeout?:boolean};
const cases:Case[]=JSON.parse(readFileSync(new URL("../../../api/trade-lifecycle-vectors.json",import.meta.url),"utf8"));
const start=1795346749,window=7200;
function match(c:Partial<Case>){
 const trade:Trade={id:"trade",revision:"1",state:c.state??"matched",maker_role:c.makerRole??"seller",maker:"maker",taker:"taker",principal_sats:"100000",fiat_currency:"USD",fiat_minor:"10000",
  policy_id:POLICY,maker_bond_sats:"5000",taker_bond_sats:"5000",maker_fee_sats:"500",taker_fee_sats:"1000",fixture:false};
 // Recorded funding only. Go exercises the same cases with a signed match;
 // the browser's separate consent checks enforce that proof before dispatch.
 const d=Object.assign({} as TradeDetails,{taker:{actor:"taker"},locks:[{role:"maker_bond"},{role:"taker_bond"}],
  makerBondPaired:c.paired,matchedAt:start,latestMatchAt:start+3600,fundingDeadline:start+window+(c.changedDeadline?1:0),directFunding:{fundingWindow:window},takerConsent:c.missingConsent?undefined:{},
  funding:c.pending?{maker:{operation:"saved",locks:[]}}:undefined,outcome:c.pairing?"pairing":undefined});
 return {trade,d};
}
for(const c of cases)test(c.name,()=>{
 const {trade,d}=match(c),at=(start+c.seconds)*1000;
 assert.deepEqual([fullySecuredMatch(trade,d),canCancelEarly(trade,c.actor,d),canCloseMakerTimeout(trade,c.actor,at,d)],
  [!!c.secured,!!c.early,!!c.makerTimeout]);
});
