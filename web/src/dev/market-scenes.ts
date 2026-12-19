import {paymentMethodsForCurrency} from "../trade/payment-order";
import {sha256} from "@noble/hashes/sha2.js";
import type {Trade} from "../protocol";
import {hex,unhex} from "../protocol";
import {details,lockValue,binding,payouts,type Participant} from "../trade/model";
import {paymentMethod,fiatForSats,currencyMinor,type OfferTerms} from "../trade/catalog";
import {closedTrade} from "../trade/view";
import {labCommand,labFixture,labRate,LAB_TIME,type LabSelection,type SceneID} from "./trade-scenes";
import type {WalletActivity} from "../wallet/activity";
import {tradeActivity} from "../trade/activity";
import {activityOrder} from "../wallet/activity-presentation";
import {ArkAddress,Transaction} from "@arkade-os/sdk";
import {escrowContract} from "../wallet/contracts";
import {financialPSBT,psbtString} from "../wallet/psbt";

import {selectedPayment} from "../trade/payment-timing";
import {depositSats,makerFeeSats,takerFeeSats} from "../trade/terms";

export function labDraft(terms:OfferTerms,at:number):Trade{
  const {trade}=labFixture({scene:"draft",maker:terms.role,viewer:terms.role},at,terms.rate);
  const d=details(trade),amount=BigInt(terms.principal),bond=depositSats(amount,terms.economics).toString();
  const id="lab-only-"+crypto.randomUUID(),first=terms.paymentOptions[0];
  return {...trade,id,principal_sats:terms.principal,minimum_sats:terms.minimum,maximum_sats:terms.principal,
    fiat_minor:terms.fiat,maximum_fiat_minor:terms.fiat,fiat_currency:terms.currency,trade_window:first.seconds,
    economics:terms.economics,maker_bond_sats:bond,taker_bond_sats:bond,maker_fee_sats:String(makerFeeSats(amount,terms.economics)),taker_fee_sats:String(takerFeeSats(amount,terms.economics)),
    details:JSON.stringify({...d,maker:{...d.maker,appearance:terms.appearance},generation:id+"-draft",
      minimumFiat:terms.minimumFiat,premiumBps:terms.premiumBps,contractDescription:terms.contractDescription,
      paymentMethod:first.method,paymentOptions:terms.paymentOptions,swift:terms.swift,reserve:terms.reserve,
      publicDuration:terms.publicDuration,latestMatchAt:d.draftExpiresAt!+terms.publicDuration,
      directFunding:{...d.directFunding,fundingWindow:terms.fundingWindow,autoPairSellerMaxSats:terms.autoPairSellerMaxSats}})};
}

const bytes=(value:string)=>sha256(new TextEncoder().encode(value));
const person=(seed:string,key:string):Participant=>({actor:hex(bytes(seed+":actor")),key,chat:hex(bytes(seed+":chat")),payoutKey:hex(bytes(seed+":payout")),address:"lab-not-a-payment-address",bitcoinAddress:"lab-not-a-payment-address",appearance:hex(bytes(seed+":portrait"))});
export function marketDataset(selection:LabSelection){
  const trades:Trade[]=[],actors:Record<string,string>={},payments:WalletActivity[]=[];
  const count=selection.scenario==="empty"?0:selection.count,rate=labRate("USD",LAB_TIME);
  const paymentMethods=paymentMethodsForCurrency(rate.currency);
  for(let index=0;index<count;index++){
    // A preset is the size of each reviewable list, held in one dataset so
    // actions move the same record between Market, offers, progress and history.
    for(const [group,scenes]of [["offer",["listed","paused","draft"]],["public",["listed"]],["progress",["matched","funded","payment_sent"]],["history",["completed","withdrawn","resolved"]]] as const){
      const scene:SceneID=group==="offer"&&selection.scenario==="paused"?"paused":scenes[index%scenes.length];
      const maker=index%2?"seller":"buyer",viewer=group==="public"?(maker==="buyer"?"seller":"buyer"):maker;
      const {trade}=labFixture({...selection,scene,maker,viewer},LAB_TIME,rate),d=details(trade);
      const id=`lab-${hex(bytes(`${selection.seed}:${group}:${index}`)).slice(0,24)}`;
      const own=person(`${selection.seed}:${id}:own`,d.maker.key),peer=person(`${selection.seed}:${id}:peer`,d.taker?.key??d.maker.key);
      d.maker=group==="public"?peer:own;if(d.taker)d.taker=peer;
      const entry=paymentMethods[index%paymentMethods.length];
      d.paymentMethod=entry.id==="custom"?"custom:Local transfer":entry.id;
      const methods=scene==="listed"&&index===0?[d.paymentMethod,"wise","revolut","paypal"]:[d.paymentMethod];
      d.paymentOptions=methods.map(method=>{
        const speed=paymentMethod(method)?.class;
        const kind=speed==="instant"?"instant":speed==="slow"?"slow":"regular";
        return {method,class:kind,seconds:method==="sepa"?172800:kind==="instant"?21600:kind==="slow"?259200:86400};
      });
      trade.trade_window=d.paymentOptions[0].seconds;
      if(d.paymentReadyAt)d.deadline=d.paymentReadyAt+selectedPayment(d).seconds;
      if(index%3===0){trade.maximum_sats="200000";trade.maximum_fiat_minor="20000";trade.maker_bond_sats="10000";d.locks=d.locks.map(lock=>({...lock,value:lockValue(trade,d,lock.role)}));}
      d.premiumBps=[0,250,-300][index%3];
      const price=(sats:string)=>currencyMinor(fiatForSats(sats,rate,d.premiumBps),rate.currency);
      d.minimumFiat=price(trade.minimum_sats!);trade.maximum_fiat_minor=price(trade.maximum_sats!);trade.fiat_minor=price(trade.principal_sats);
      // Non-payable fixture IDs and signatures never pass financial admission.
      d.generation=`lab-generation-${id}`;
      if(d.dispute)d.dispute={...d.dispute,command:{...d.dispute.command,actor:own.actor,trade_id:id}};
      if(d.paymentReport)d.paymentReport.command={...d.paymentReport.command,actor:maker==="buyer"?d.maker.actor:d.taker!.actor,trade_id:id};
      trade.id=id;trade.maker=d.maker.actor;trade.taker=d.taker?.actor;trade.details=JSON.stringify(d);
      if(group==="history")trade.event_at=new Date(LAB_TIME-index*4*3600000).toISOString();
      trades.push(trade);actors[id]=own.actor;
    }
    const id=`lab-payment-${hex(bytes(`${selection.seed}:payment:${index}`)).slice(0,24)}`;
    const kind:WalletActivity["kind"]=["Ark transfer","Bitcoin withdrawal","Lightning receive","Lightning send","Bitcoin boarding"][index%5] as WalletActivity["kind"];
    const incoming=kind==="Lightning receive"||kind==="Bitcoin boarding"||kind==="Ark transfer"&&index%2===0;
    payments.push({id,kind,direction:incoming?"in":"out",amount:10000+index*100,status:selection.scenario==="mixed"&&index%3===0?"waiting":kind==="Bitcoin withdrawal"?"confirmed":"completed",
      createdAt:LAB_TIME-index*4*3600000,fee:kind==="Bitcoin withdrawal"?214:index%5===3?111:0,txid:hex(bytes(id+":tx")),nativeIntent:kind==="Bitcoin withdrawal"});
  }
  const linked=selection.surface==="wallet"?trades.filter(trade=>["funded","payment_sent","completed","resolved"].includes(trade.state)).slice(0,8):[];
  const observed:{id:string}[]=[];
  for(const trade of linked){
    const d=details(trade),operator=unhex(d.operator);
    d.maker.address=new ArkAddress(operator,bytes(trade.id+":maker-output"),"tark").encode();
    if(d.taker)d.taker.address=new ArkAddress(operator,bytes(trade.id+":taker-output"),"tark").encode();
    d.feeAddress=new ArkAddress(operator,bytes("lab-arbitrator-output"),"tark").encode();
    // Only this temporary construction view has SDK-shaped IDs. The rendered
    // sample retains non-payable lab IDs and has no valid financial signatures.
    const plan={...trade,id:"00000001-0000-4000-8000-000000000001",details:JSON.stringify({...d,generation:"00000001-0000-4000-8000-000000000002"})};
    for(const lock of d.locks)lock.script=hex(escrowContract(binding(plan,lock.role)).pkScript);
    plan.details=JSON.stringify({...d,generation:"00000001-0000-4000-8000-000000000002"});
    trade.details=JSON.stringify(d);
    const tx=new Transaction({version:2,allowUnknownOutputs:true}),checkpoints:string[]=[];
    for(const lock of d.locks){
      const cp=new Transaction({version:2,allowUnknownOutputs:true});cp.addInput({txid:lock.txid,index:lock.vout,witnessUtxo:{script:unhex(lock.script),amount:BigInt(lock.value)}});
      cp.addOutput({script:Uint8Array.of(0x51),amount:BigInt(lock.value)});
      checkpoints.push(psbtString(cp));tx.addInput({txid:cp.id,index:0});
    }
    for(const output of payouts(plan))tx.addOutput({script:output.script,amount:output.amount});
    const payout={signedArkTx:psbtString(tx),checkpointTxs:checkpoints,pendingProof:"lab-not-an-authorization"};
    if(d.outcome==="dispute"||trade.state==="completed")d.released=payout;else d.payout=payout;
    trade.event_at=new Date(LAB_TIME-linked.indexOf(trade)*30000).toISOString();trade.details=JSON.stringify(d);
    if(["completed","resolved"].includes(trade.state))observed.push({id:financialPSBT(payout.signedArkTx).id});
  }
  const activity=[...payments,...tradeActivity(linked,trade=>actors[trade.id],observed).rows].sort(activityOrder);
  return {trades,actors,payments,activity};
}
export function labMove(trade:Trade,scene:SceneID,at=LAB_TIME){
  const next={...trade,revision:String(BigInt(trade.revision)+1n),event_at:new Date(at).toISOString()};
  if(scene==="paused"||scene==="listed"&&trade.state==="paused")return {...next,state:scene};
  const previous=details(trade);
  // The standalone settled scene has a different award. A reviewed ruling
  // keeps its selected trader and exact allocation through settlement.
  if((scene==="adjudicating"||scene==="resolved")&&previous.ruling){
    const executor=previous.executor??(previous.approvers==="either"?undefined:previous.approvers);
    return {...next,state:scene,details:JSON.stringify({...previous,executor})};
  }
  const projected=labFixture({scene,maker:trade.maker_role,viewer:trade.maker_role},at).trade,d=details(projected);
  const unmatched=["draft","listed","paused","withdrawing","withdrawn"].includes(projected.state);
  Object.assign(d,{maker:previous.maker,contractDescription:previous.contractDescription,reserve:previous.reserve,generation:previous.generation,rate:previous.rate,premiumBps:previous.premiumBps,paymentOptions:previous.paymentOptions,swift:previous.swift,directFunding:previous.directFunding,latestMatchAt:previous.latestMatchAt,publicDuration:previous.publicDuration,publicUntil:scene==="listed"&&trade.state==="draft"?Math.floor(at/1000)+previous.publicDuration:previous.publicUntil,draftExpiresAt:previous.draftExpiresAt,discardedAt:previous.discardedAt,paymentMethod:previous.paymentMethod,minimumFiat:previous.minimumFiat,
    ...(!unmatched?{taker:previous.taker??person(trade.id+":matched-peer",d.taker!.key),...(previous.matchedAt?{matchedAt:previous.matchedAt}:{}),...(previous.deadline?{deadline:previous.deadline}:{})}:{}),
    ...(previous.acceptedRate?{acceptedRate:previous.acceptedRate}:{})});
  if(!unmatched){
    d.takerConsent=previous.takerConsent??labCommand("match",d.taker!.actor);
    if(d.paymentReport)d.paymentReport.command={...d.paymentReport.command,actor:trade.maker_role==="buyer"?d.maker.actor:d.taker!.actor,trade_id:trade.id};
    if(!previous.matchedAt)d.matchedAt=Math.floor(at/1000);
    if(d.directFunding)d.fundingDeadline=d.matchedAt!+d.directFunding.fundingWindow;
    if(scene==="funded"||previous.paymentReadyAt){
      d.paymentReadyAt=previous.paymentReadyAt??Math.floor(at/1000);
      d.deadline=d.paymentReadyAt+selectedPayment(d).seconds;
    }
  }
  if(scene==="bond-pending"||scene==="bond-settled"){
    const consent=labCommand("cancel_early",d.taker!.actor,{makerTimeout:true});
    const early=d.earlyCancellation!;
    early.returns={[d.taker!.actor]:{...Object.values(early.returns)[0],consent}};
    early.consent=consent;
    early.penalty!.at=d.latestMatchAt!+d.directFunding!.fundingWindow;
  }
  d.locks=d.locks.map(lock=>({...lock,value:lockValue(trade,d,lock.role)}));
  return {...next,state:projected.state,taker:unmatched?undefined:d.taker?.actor,details:JSON.stringify(d)};
}
export function labTrades(trades:Trade[],surface:LabSelection["surface"],actors:Record<string,string>){
  return trades.filter(trade=>surface==="market"?trade.state==="listed":surface==="offers"?trade.maker===actors[trade.id]&&["draft","listed","paused","withdrawing"].includes(trade.state):surface==="history"?closedTrade(trade,actors[trade.id]):!["draft","listed","paused","withdrawing"].includes(trade.state)&&!closedTrade(trade,actors[trade.id]));
}
