import {financialPSBT, psbtString} from "../src/wallet/psbt";
import {tradeCryptoFixture,signDirectFixture} from "./trade-fixture";
import {
  earlyReturnTrade,
  details,
  tradeCommandBytes,
  type TradeCommand,
  type Payout,
  type TradeDetails,
  payoutTemplate,
} from "../src/trade/model";
import {signTrade} from "../src/wallet/keys";
import {COORDINATOR,NETWORK,type Trade} from "../src/protocol";

export async function earlyCancelFixture(maker:"buyer"|"seller",canceller:"buyer"|"seller",paired=false,roles?:TradeDetails["locks"][number]["role"][]){
 const f=await tradeCryptoFixture(maker,undefined,undefined,undefined,paired);
 const d=f.data;
 delete d.paymentReadyAt;delete d.deadline;delete d.timingProof;delete d.payout;delete d.releaseConsent;

 f.trade.state="matched";
 const signed=(role:"buyer"|"seller",action:TradeCommand["action"],payload:unknown,revision=f.trade.revision)=>{
  const command:TradeCommand={action,actor:f[`${role}Member`].actor,trade_id:f.trade.id,command_id:crypto.randomUUID(),expected_revision:revision,network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify(payload)};
  return {command,signature:signTrade(tradeCommandBytes(command),f[role],f.trade.id)};
 };
 d.makerConsent=signed(maker,"draft",{person:d.maker,policy:f.trade.policy_id,currency:f.trade.fiat_currency,paymentMethods:d.paymentMethods,paymentOptions:d.paymentOptions,publicDuration:d.publicDuration,paymentMethod:d.paymentMethod,window:d.window,generation:d.generation,principal:f.trade.maximum_sats,fiat:f.trade.maximum_fiat_minor,makerRole:maker,minimum:f.trade.minimum_sats,minimumFiat:d.minimumFiat,rate:d.rate});
 const taker=maker==="buyer"?"seller":"buyer";
 d.takerConsent=signed(taker,"match",{person:d.taker,policy:f.trade.policy_id,currency:f.trade.fiat_currency,paymentMethods:d.paymentMethods,paymentOptions:d.paymentOptions,publicDuration:d.publicDuration,paymentMethod:d.paymentMethod,window:d.window,principal:f.trade.principal_sats,fiat:f.trade.fiat_minor,rate:d.acceptedRate});
 if(d.directFunding){
  if(maker==="buyer")d.directFunding.autoPairBuyer=true;
  await signDirectFixture(f);
 }
 if(roles)d.locks=d.locks.filter(lock=>roles.includes(lock.role));
 f.trade.details=JSON.stringify(d);
 const initial=structuredClone(f.trade);
 const proposal=(trade:Trade,role:"buyer"|"seller")=>{
  const plan=earlyReturnTrade(trade,f[`${role}Member`].actor),template=payoutTemplate(f.wallet,plan);
  return {signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)};
 };
 const approve=async(trade:Trade,role:"buyer"|"seller",payout:Payout)=>{
  const next=details(trade),actor=f[`${role}Member`].actor;
  const consent=signed(role,next.earlyCancellation?"return_cancelled":"cancel_early",{generation:d.generation,previousState:trade.state,locks:d.locks,payout},trade.revision);
  next.earlyCancellation??={consent,returns:{}};next.outcome="early_refund";
  const signedPayout={signedArkTx:psbtString(await f.arbiter.sign(financialPSBT(payout.signedArkTx))),checkpointTxs:await Promise.all(payout.checkpointTxs.map(async cp=>psbtString(await f.arbiter.sign(financialPSBT(cp))))),pendingProof:psbtString(await f.arbiter.sign(financialPSBT(payout.pendingProof)))};
  next.earlyCancellation.returns[actor]={consent,payout:signedPayout};
  return {...trade,state:"refunding" as const,revision:String(BigInt(trade.revision)+1n),details:JSON.stringify(next)};
 };
 const unsigned=proposal(initial,canceller),cancelled=await approve(initial,canceller,unsigned);
 return {...f,initial,cancelled,unsigned,proposal,approve,signed};
}
