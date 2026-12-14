import {ArkAddress,canSpendOffchain,type Wallet} from "@arkade-os/sdk";
import {hex,type Trade} from "../protocol";
import {details,type SettlementPlan,type TradeMember} from "../trade/model";
import type {EscrowFunding} from "./escrow-exit";
import type {FinancialJournal,FinancialOperation,SubmitRecord} from "./financial";
import {financialPSBT,selectedInputs} from "./psbt";

// The sale stays in the maker's own wallet at publication output 1. Only
// output 0 is subject to the offer timeout. A hold is never a spend signature.
export function saleReserveUntil(funding?:EscrowFunding){
  const trade=funding?.trade;
  if(trade?.action!=="publish")return;
  const d=details(trade.snapshot);
  if(d.directFunding?.autoPairSellerMaxSats)return d.latestMatchAt!+d.directFunding.fundingWindow;
}

export function reserveSpentBy(submit:SubmitRecord){
  const trade=submit.payment?.trade;
  if(!trade||trade.member.actor!==trade.snapshot.maker||trade.snapshot.maker_role!=="seller")return;
  const d=details(trade.snapshot);
  if(!d.directFunding?.autoPairSellerMaxSats||d.makerBondPaired)return;
  const bond=d.locks.find(l=>l.role==="maker_bond");
  if(bond?.vout===0&&selectedInputs(submit.request).some(p=>p.txid===bond.txid&&p.vout===0&&p.script===bond.script&&p.value===BigInt(bond.value)))return bond.txid;
}

// Batch returns and rollovers can consume the deposit without a local payment.
// Retire only the hold from this maker's own authenticated publication.
export async function retireSale(journal:FinancialJournal,trade:Trade,current:()=>void){
  const d=details(trade);
  let generation=d.generation,id:string|undefined;
  if(d.directFunding?.autoPairSellerMaxSats){
    if(d.makerBondPaired)return;
    id=d.locks.find(l=>l.role==="maker_bond")?.txid;
  }else{
    // After a lost rollover reply only the new offer may be available.
    // Its verified maker consent identifies the exact previous deposit.
    const {renewFrom,payout}=JSON.parse(d.makerConsent.command.payload);
    if(!renewFrom||!payout||renewFrom===generation)return;
    const [bond,other]=selectedInputs(payout);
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
  const publish=submit.funding?.trade;
  if(!publish||publish.action!=="publish"||publish.member.actor!==trade.maker||publish.member.id!==trade.id||
    publish.member.generation!==generation||publish.member.address!==d.maker.address||
    generation===d.generation&&details(publish.snapshot).makerConsent.signature!==d.makerConsent.signature)return;
  await journal.prepare(id,{stage:"sale-retired",arkTxid:id},current);
  return true;
}

export function checkSaleOutput(funding:EscrowFunding,tx:ReturnType<typeof financialPSBT>){
  const trade=funding.trade;
  if(trade?.action!=="publish")return;
  const d=details(trade.snapshot),cap=d.directFunding?.autoPairSellerMaxSats;
  if(!cap)return;
  const output=tx.getOutput(1);
  if(!funding.owned?.includes(1)||!output?.script||output.amount!==BigInt(cap)||
    trade.member.actor!==trade.snapshot.maker||trade.member.address!==d.maker.address||
    hex(output.script)!==hex(ArkAddress.decode(trade.member.address).pkScript))
    throw new Error("The sale reserve differs from the approved amount or wallet.");
}

// A match can carry a new exchange rate. Only the original, signed single
// amount and its own publication can authorize an unattended wallet action.
export function salePublication(plan:SettlementPlan,member:TradeMember,operation?:FinancialOperation){
  const {trade,details:d}=plan,cap=d.directFunding?.autoPairSellerMaxSats;
  const bond=d.locks.find(l=>l.role==="maker_bond");
  if(!cap||trade.id!==member.id||trade.maker_role!=="seller"||trade.maker!==member.actor||trade.state!=="matched"||
    d.generation!==member.generation||d.makerBondPaired||!d.taker||!bond||bond.vout!==0||
    !d.fundingDeadline||Date.now()>=d.fundingDeadline*1000||operation?.status!=="observed"||operation.id!==bond.txid||
    !operation.saleUntil||operation.saleUntil<d.fundingDeadline)return;
  const submit=operation.stages.get("submit");
  if(submit?.stage!=="submit"||submit.protocol!=="arket.market.v1"||!submit.funding?.trade)return;
  const saved=submit.funding.trade,original=details(saved.snapshot);
  if(saved.action!=="publish"||saved.snapshot.id!==trade.id||saved.snapshot.maker!==member.actor||
    saved.member.id!==trade.id||saved.member.generation!==d.generation||
    saved.member.address!==member.address||original.makerConsent.signature!==d.makerConsent.signature||
    original.directFunding?.autoPairSellerMaxSats!==cap||saved.snapshot.principal_sats!==cap||
    trade.fiat_minor!==saved.snapshot.fiat_minor||d.minimumFiat!==trade.fiat_minor)return;
  const tx=financialPSBT(submit.request.signedArkTx),deposit=tx.getOutput(0);
  if(tx.id!==bond.txid||deposit.amount!==BigInt(bond.value)||hex(deposit.script!)!==bond.script)return;
  checkSaleOutput(submit.funding,tx);
  return {txid:bond.txid,vout:1,value:Number(cap),script:hex(tx.getOutput(1).script!)};
}

export async function readReservedSale(wallet:Wallet,expected:NonNullable<ReturnType<typeof salePublication>>){
  const {txid,vout,script,value}=expected;
  const {vtxos,page}=await wallet.indexerProvider.getVtxos({outpoints:[{txid,vout}]});
  const coin=vtxos[0];
  if(page&&page.current<page.total||vtxos.length!==1||coin.txid!==txid||coin.vout!==vout||
    coin.script!==script||coin.value!==value||coin.assets?.length||!canSpendOffchain(coin,{timestamp:new Date()})||
    wallet.isVtxoReserved(expected))return;
  const [owned]=await (await wallet.getContractManager()).annotateVtxos([coin]);
  if(owned?.txid===txid&&owned.vout===vout&&owned.script===script&&owned.value===value)return owned;
}
