import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {test} from "node:test";
import {POLICY,type Trade} from "../protocol";
import {canCancelEarly,canCloseMakerTimeout,fullySecuredMatch,jointPaymentReady,needsRenewedPayout} from "./lifecycle";
import {labCommand,labFixture} from "../dev/trade-scenes";
import {followUpFor} from "./follow-up";
import type {TradeDetails} from "./model";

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

for(const maker of ["buyer","seller"] as const)
test(`only an actual joint take wakes the buyer for the payout with a ${maker} maker, including after reporting`,()=>{
 const {trade}=labFixture({scene:"funded",maker,viewer:"buyer"});
 const d:TradeDetails=JSON.parse(trade.details!);
 d.directFunding.readyOnJoint=true;
 d.offlinePairing={limitSats:maker==="buyer"?"0":"110000",joint:true,operation:d.locks[0].txid};
 d.locks[1]={...d.locks[1],txid:d.locks[0].txid,vout:1};
 d.readinessRenewal=labCommand("renew_escrow",trade.taker!,{locks:d.locks});
 const view=(edits:Partial<TradeDetails>={},state:Trade["state"]="funded")=>({...trade,state,details:JSON.stringify({...d,...edits})});
 assert.equal(jointPaymentReady(d),false);
 assert.equal(needsRenewedPayout(view()),false);
 d.takerConsent=labCommand("match",trade.taker!,{take:{joint:{}}});
 assert.equal(jointPaymentReady(d),true);
 assert.equal(needsRenewedPayout(view({directFunding:{...d.directFunding,readyOnJoint:undefined}})),false);
 assert.equal(needsRenewedPayout(view({readinessRenewal:undefined})),false);
 assert.equal(needsRenewedPayout(view({paymentReadyAt:d.matchedAt!+1})),false);
 const stripped=view({paymentReadyAt:undefined,deadline:undefined},"matched");
 assert.equal(canCancelEarly(stripped,trade.taker!),false);
 assert.equal(canCloseMakerTimeout(stripped,trade.taker!,d.fundingDeadline!*1000),false);
 assert.equal(needsRenewedPayout(view({},"cancelling")),false);
 assert.equal(needsRenewedPayout(view({},"payment_sent")),false);
 const paymentReport=labCommand("paid",maker==="buyer"?trade.maker:trade.taker!);
 const payout={signedArkTx:"lab-only",pendingProof:"lab-only",checkpointTxs:[]};
 for(const pending of [view(),view({paymentReport},"payment_sent")]){
  assert.equal(needsRenewedPayout(pending),true);
  assert.equal(followUpFor(pending,"buyer").action,"renew_escrow");
  assert.equal(followUpFor(pending,"seller").action,undefined);
  assert.equal(needsRenewedPayout(pending,{...JSON.parse(pending.details),payout}),false);
 }
 const readinessProof={commitmentTxid:"lab",refreshedAt:1,locks:d.locks,signature:"lab"};
 assert.equal(needsRenewedPayout(view({readinessProof})),false);
 assert.equal(needsRenewedPayout(view({readinessProof,renewal:d.readinessRenewal})),true);
 assert.equal(needsRenewedPayout(view({readinessProof,renewal:d.readinessRenewal,paymentReport},"payment_sent")),false);
});
