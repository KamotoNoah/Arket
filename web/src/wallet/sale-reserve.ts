import {ArkAddress,canSpendOffchain,type Wallet} from "@arkade-os/sdk";
import {TradeValidationError,hex,type Trade} from "../protocol";
import {makerBondMaturity} from "../trade/lifecycle";
import {details,type SettlementPlan,type TradeDetails,type TradeMember} from "../trade/model";
import {automaticPairingLimit,spendableSaleSats} from "../trade/terms";
import type {EscrowFunding,FinancialJournal,FinancialOperation,SubmitRecord} from "./financial";
import {financialPSBT,parseSubmit} from "./psbt";

// Keep the signed publication available across unlock until its last possible
// match. Only earlier offers with an explicit output 1 reserve hold any sats.
export function saleApprovalUntil(funding?:EscrowFunding){
  if(funding?.snapshot.state!=="draft"||funding.snapshot.maker_role!=="seller")return;
  const d=details(funding.snapshot);
  if(!d.directFunding.autoPairSellerMaxSats&&!funding.offlinePairing)return;
  const maturity=makerBondMaturity(d);
  if(!maturity)throw new TradeValidationError("The sale has no valid signed deadline.");
  return maturity;
}

export function reserveSpentBy(submit:SubmitRecord){
  const trade=submit.payment;
  if(!trade||trade.member.actor!==trade.snapshot.maker||trade.snapshot.maker_role!=="seller")return;
  const d=details(trade.snapshot);
  if(!d.directFunding?.autoPairSellerMaxSats||d.makerBondPaired)return;
  const bond=d.locks.find(l=>l.role==="maker_bond");
  if(bond?.vout===0&&parseSubmit(submit.request).inputs.some(p=>p.txid===bond.txid&&p.vout===0&&p.script===bond.script&&p.value===BigInt(bond.value)))return bond.txid;
}

// Batch returns and rollovers can consume the deposit without a local payment.
// Retire only the hold from this maker's own authenticated publication.
export async function retireSale(journal:FinancialJournal,d:TradeDetails,current:()=>void){
  const draft=d.makerConsent.command;
  let generation=d.generation,id:string|undefined;
  if(d.directFunding.autoPairSellerMaxSats){
    if(d.makerBondPaired)return;
    id=d.locks.find(l=>l.role==="maker_bond")?.txid;
  }else{
    // After a lost rollover reply only the new offer may be available.
    // Its verified maker consent identifies the exact previous deposit.
    const {renewFrom,payout}=JSON.parse(draft.payload);
    if(!renewFrom||!payout||renewFrom===generation)return;
    const [bond,other]=parseSubmit(payout).inputs;
    if(other||bond.vout!==0)return;
    id=bond.txid;
    generation=renewFrom;
  }
  if(!id)return;
  const entry=journal.operations.get(id),submit=entry?.stages.get("submit");
  // A fresh restore can have the verified finalization before local observation.
  // Retire only the optional output hold. The original inputs remain excluded
  // until the journal independently observes the funding transaction.
  if(!entry?.saleUntil||!entry.stages.has("finalize")||submit?.stage!=="submit")return;
  const publish=submit.funding;
  if(!publish||publish.snapshot.state!=="draft"||publish.member.actor!==draft.actor||publish.member.id!==draft.trade_id||
    publish.member.generation!==generation||publish.member.address!==d.maker.address||
    generation===d.generation&&details(publish.snapshot).makerConsent.signature!==d.makerConsent.signature)return;
  await journal.prepare(id,{stage:"sale-retired",arkTxid:id},current);
  return true;
}

export function checkSaleOutput(funding:EscrowFunding,tx:ReturnType<typeof financialPSBT>){
  const d=details(funding.snapshot);
  if(funding.deferSale!==undefined&&(funding.deferSale!==true||!funding.offlinePairing||funding.snapshot.maker_role!=="seller"))
    throw new TradeValidationError("Only an approved sale can be prepared after a top-up.");
  if(funding.sharedSale!==undefined&&(funding.deferSale||!funding.offlinePairing||funding.snapshot.maker_role!=="seller"))
    throw new TradeValidationError("Only an approved sale can share sale funds.");
  if(funding.offlinePairing!==undefined){
    const approval=funding.offlinePairing;
    if(!approval||!d.offlinePairing||Object.keys(approval).some(key=>key!=="limitSats"&&key!=="joint")||
      typeof approval.limitSats!=="string"||approval.joint!==d.offlinePairing.joint||
      approval.joint!==undefined&&(funding.snapshot.maker_role!=="buyer"||approval.joint!==true)||
      funding.member.actor!==funding.snapshot.maker||
      funding.member.address!==d.maker.address||approval.limitSats!==automaticPairingLimit(funding.snapshot,d))
      throw new TradeValidationError(funding.snapshot.maker_role==="seller"?
        "Automatic funding differs from the approved fixed sale.":"Automatic funding differs from the approved buyer deposit.");
    if(d.offlinePairing.operation!==undefined||approval.limitSats!==d.offlinePairing.limitSats||
       !funding.deferSale&&!funding.sharedSale&&funding.snapshot.maker_role==="seller"&&tx.getOutput(1)?.amount!==spendableSaleSats(approval.limitSats))
      throw new TradeValidationError("The funding output differs from the approved limit.");
    return;
  }
  if(funding.snapshot.state!=="draft")return;
  if(d.offlinePairing)throw new TradeValidationError(funding.snapshot.maker_role==="seller"?
    "Missing automatic sale approval.":"Missing buyer deposit approval.");
  const cap=d.directFunding?.autoPairSellerMaxSats;
  if(!cap)return;
  const output=tx.getOutput(1);
  if(!output?.script||!Object.hasOwn(funding.contracts,hex(output.script))||output.amount!==BigInt(cap)||
    funding.member.actor!==funding.snapshot.maker||funding.member.address!==d.maker.address||
    hex(output.script)!==hex(ArkAddress.decode(funding.member.address).pkScript))
    throw new TradeValidationError("The sale reserve differs from the approved amount or wallet.");
}

// A match can carry a new exchange rate. Only the original, signed single
// amount and its own publication can authorize an unattended wallet action.
export function salePublication(plan:SettlementPlan,member:TradeMember,operation?:FinancialOperation){
  const {trade,details:d}=plan,cap=d.directFunding?.autoPairSellerMaxSats;
  const bond=d.locks.find(l=>l.role==="maker_bond");
  if(!cap||d.offlinePairing||trade.id!==member.id||trade.maker_role!=="seller"||trade.maker!==member.actor||trade.state!=="matched"||
    d.generation!==member.generation||d.makerBondPaired||!d.taker||!bond||bond.vout!==0||
    !d.fundingDeadline||Date.now()>=d.fundingDeadline*1000||operation?.status!=="observed"||operation.id!==bond.txid||
    !operation.saleUntil||operation.saleUntil<d.fundingDeadline)return;
  const submit=operation.stages.get("submit");
  if(submit?.stage!=="submit"||submit.protocol!=="arket.market.v1"||!submit.funding)return;
  const saved=submit.funding,original=details(saved.snapshot);
  if(saved.snapshot.state!=="draft"||saved.snapshot.id!==trade.id||saved.snapshot.maker!==member.actor||
    saved.member.id!==trade.id||saved.member.generation!==d.generation||saved.member.actor!==member.actor||
    saved.member.address!==member.address||member.address!==d.maker.address||original.makerConsent.signature!==d.makerConsent.signature||
    original.directFunding?.autoPairSellerMaxSats!==cap||saved.snapshot.principal_sats!==cap||
    trade.fiat_minor!==saved.snapshot.fiat_minor||d.minimumFiat!==trade.fiat_minor)return;
  const tx=financialPSBT(submit.request.signedArkTx),deposit=tx.getOutput(0);
  if(tx.id!==bond.txid||deposit.amount!==BigInt(bond.value)||hex(deposit.script!)!==bond.script)return;
  checkSaleOutput(saved,tx);
  return {txid:bond.txid,vout:1,value:Number(cap),script:hex(tx.getOutput(1).script!)};
}

type Reserve=NonNullable<ReturnType<typeof salePublication>>;
// One exact outpoint query for a reserved sale. Keep the original validation
// and freshness checks independent for the wallet coin and the two deposits.
export async function observeSale(wallet:Wallet,trade:Trade,reserve:Reserve){
  const outpoints=details(trade).locks.map(({txid,vout})=>({txid,vout}));
  outpoints.push({txid:reserve.txid,vout:reserve.vout});
  const {vtxos,page}=await wallet.indexerProvider.getVtxos({outpoints});
  const held=(v:{txid:string;vout:number})=>v.txid===reserve.txid&&v.vout===reserve.vout;
  return {escrow:{page,vtxos:vtxos.filter(v=>!held(v))},sale:{page,vtxos:vtxos.filter(held)}};
}
export type SaleObservation=ReturnType<typeof observeSale>;

export async function readReservedSale(wallet:Wallet,expected:Reserve,batch?:SaleObservation){
  const {txid,vout,script,value}=expected;
  const {vtxos,page}=batch?(await batch).sale:await wallet.indexerProvider.getVtxos({outpoints:[{txid,vout}]});
  const coin=vtxos[0];
  if(page&&page.current<page.total||vtxos.length!==1||coin.txid!==txid||coin.vout!==vout||
    coin.script!==script||coin.value!==value||coin.assets?.length||!canSpendOffchain(coin,{timestamp:new Date()})||
    wallet.isVtxoReserved(expected))return;
  const [owned]=await (await wallet.getContractManager()).annotateVtxos([coin]);
  if(owned?.txid===txid&&owned.vout===vout&&owned.script===script&&owned.value===value)return owned;
}
