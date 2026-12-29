import {sellerFunded} from "./lifecycle";
import {tradeEventTime} from "./view";
import {makerPenalty,details,roleOf,validateTradePolicy,participant,rulingBundle,rulingUsesBitcoin} from "./model";
import {hex,type Trade} from "../protocol";
import {ArkAddress} from "@arkade-os/sdk";
import type {Payout,TradeDetails} from "./model";
import type {WalletActivity} from "../wallet/activity";
import {financialPSBT} from "../wallet/psbt";
import {allocateContributions,contributionOwner,penaltySats} from "./terms";

// Read the exact bound outputs, rather than rebuilding a financial plan just
// to display its observation. Dispatch still uses the SDK's full verification.
type ActivityPayout=Pick<Payout,"signedArkTx"|"checkpointTxs">;
function received(trade:Trade,payout:ActivityPayout,role:"buyer"|"seller",d=details(trade)){
 const script=hex(ArkAddress.decode(participant(trade,role,d).address).pkScript),tx=financialPSBT(payout.signedArkTx);
 let amount=0;for(let i=0;i<tx.outputsLength;i++){const out=tx.getOutput(i);if(out.script&&hex(out.script)===script)amount+=Number(out.amount??0n);}
 if(!Number.isSafeInteger(amount)||amount<0)throw new Error("Invalid observed trade amount.");return amount;
}
const submittedPayout=(trade:Trade,d=details(trade))=>{if(d.outcome==="dispute"&&rulingUsesBitcoin(trade,d))return;return d.released??(d.outcome==="dispute"&&d.executor&&d.rulingSelection?rulingBundle(trade,d):undefined);};
type ReturnLeg={batch?:true;observed?:string;payout:ActivityPayout};

// The taker's timeout return and the timelocked maker penalty are independent
// spends. Index both for wallet observations, including when maker change is zero.
function returnLegs(trade:Trade,early:NonNullable<TradeDetails["earlyCancellation"]>){
 const legs:[string,ReturnLeg][]=Object.entries(early.returns);
 const claim=early.makerTimeout&&early.penalty;
 if(claim&&claim.operation===financialPSBT(claim.arkTx).id)
   legs.push([trade.maker,{payout:{signedArkTx:claim.arkTx,checkpointTxs:[claim.checkpoint]}}]);
 return legs;
}
export type TradeSpend={id:string;trade:string;inputs:{txid:string;vout:number;script:string;spender:string}[]};
type CachedTradeBinding={raw:string;parsed:TradeDetails;covered:string[];ids:string[];spends:TradeSpend[];returns?:[string,ReturnLeg][]};
const bindingCache=new WeakMap<Trade,CachedTradeBinding>();
function inspectTradeBindings(trade:Trade):CachedTradeBinding|undefined{
 if(!trade.details)return undefined;
 const existing=bindingCache.get(trade);
 if(existing&&existing.raw===trade.details)return existing;
 let parsed:TradeDetails;
 try{
  parsed=details(trade);
  validateTradePolicy(trade,parsed);
 }catch{
  // Unknown terms must never hide an ordinary wallet receipt.
  return;
 }
 const covered:string[]=[],ids:string[]=[],spends:TradeSpend[]=[];
 const entry:CachedTradeBinding={raw:trade.details,parsed,covered,ids,spends};
 try{
  for(const lock of parsed.locks)covered.push(lock.txid);
  if(parsed.offlinePairing?.operation)covered.push(parsed.offlinePairing.operation);
  if(parsed.pairingConsent){const saved=JSON.parse(parsed.pairingConsent.command.payload),p=saved.payout;if(saved.operation)covered.push(saved.operation);if(p)covered.push(financialPSBT(p.signedArkTx).id);for(const lock of saved.locks??[])covered.push(lock.txid);}
  const candidates:ActivityPayout[]=[];
  if(parsed.earlyCancellation){
    entry.returns=returnLegs(trade,parsed.earlyCancellation);
    for(const [,leg] of entry.returns){
      if(!leg.batch)candidates.push(leg.payout);
      else if(leg.observed){covered.push(leg.observed);ids.push(leg.observed);}
    }
  }else if(parsed.outcome!=="pairing"){
    const submitted=submittedPayout(trade,parsed);
    if(submitted)candidates.push(submitted);
  }
  for(const payout of candidates){const id=financialPSBT(payout.signedArkTx).id;covered.push(id);ids.push(id);
   const checkpoints=payout.checkpointTxs.map(financialPSBT);
   spends.push({id,trade:trade.id,inputs:checkpoints.map(tx=>{const input=tx.getInput(0);return {txid:hex(input.txid??new Uint8Array()),vout:input.index!,script:hex(input.witnessUtxo?.script??new Uint8Array()),spender:tx.id};})});
  }
 }catch{/* Unsupported retained evidence has no executable display outcome. */}
 bindingCache.set(trade,entry);
 return entry;
}
// UI projection from already loaded trade terms plus the SDK/journal's exact
// transaction observations. State labels never establish receipt or unlock.
export function tradeActivityBindings(trades:readonly Trade[]){
 const covered=new Set<string>(),settlements=new Map<string,string[]>(),spends:TradeSpend[]=[];
 for(const trade of trades){
  const entry=inspectTradeBindings(trade);
  if(!entry)continue;
  for(const id of entry.covered)covered.add(id);
  spends.push(...entry.spends);
  settlements.set(trade.id,entry.ids);
 }
 return {covered,settlements,spends,txids:[...new Set([...settlements.values()].flat())]};
}
export function tradeActivity(trades:readonly Trade[],actorFor:(trade:Trade)=>string|undefined,observed:readonly {id:string;createdAt?:number}[]){
 const owned=trades.filter(trade=>{const actor=actorFor(trade);return !!actor&&!!roleOf(trade,actor);});
 const rows:WalletActivity[]=[],evidence=new Map(observed.map(value=>[value.id,value])),bindings=tradeActivityBindings(owned);
 for(const trade of owned){
  const actor=actorFor(trade),entry=inspectTradeBindings(trade);if(!actor||!entry)continue;const role=roleOf(trade,actor);if(!role)continue;
  const d=entry.parsed,own=d.locks.filter(lock=>contributionOwner(lock.role,trade.maker_role)===role);
  const contributed=own.reduce((sum,lock)=>sum+lock.value,0);
  let locked=contributed,spent=0,payout=0,returned=0,penalty=0,fee=0,complete=false,observedAny=false,txid:string|undefined;
  let compensation:NonNullable<WalletActivity["breakdown"]>["compensation"];
  const principal=role==="seller"&&sellerFunded(trade,d)?Number(trade.principal_sats):0,deposit=contributed-principal;
  try{
  if(d.earlyCancellation){
   let unresolved=false;
   const early=d.earlyCancellation;
   const paysPenalty=early.makerTimeout?actor===trade.maker:early.consent.command.actor===actor;
   for(const [owner,leg]of entry.returns??[]){
    if(leg.batch&&owner!==actor)continue;
    const id=leg.batch?leg.observed:financialPSBT(leg.payout.signedArkTx).id,amount=leg.batch?contributed:received(trade,leg.payout,role,d);
    if(!id){unresolved=true;continue;}
    const spendsOwn=owner===actor;
    if(!spendsOwn&&!amount)continue;
    // Show the exact destination amount separately. It only enters payout
    // and net after the wallet has observed this specific spend.
    if(!spendsOwn)compensation={amount,received:evidence.has(id)};
    txid??=id;
    if(!evidence.has(id)){unresolved=true;continue;}
    payout+=amount;observedAny=true;txid=id;
    if(spendsOwn){
     spent=contributed;locked=0;
     if(paysPenalty)penalty=Number(actor===trade.maker?makerPenalty(trade):penaltySats(BigInt(deposit),trade.economics));
     returned=deposit-penalty;
    }
   }
   complete=observedAny&&!unresolved&&locked===0;
  }else{
   txid=bindings.settlements.get(trade.id)?.[0];complete=!!txid&&evidence.has(txid);
   if(complete){
    observedAny=true;spent=contributed;
    payout=received(trade,submittedPayout(trade,d)!,role,d);locked=0;
    fee=d.outcome?0:Number(role===trade.maker_role?trade.maker_fee_sats:trade.taker_fee_sats);
    if(d.outcome==="dispute"&&d.allocation){
     const allocation=allocateContributions(trade,d.allocation);
     returned=allocation.rows.filter(row=>row.role!=="principal"&&contributionOwner(row.role,trade.maker_role)===role).reduce((sum,row)=>sum+Number(row[role]),0);
     const bondFee=allocation.rows.filter(row=>row.role!=="principal"&&contributionOwner(row.role,trade.maker_role)===role).reduce((sum,row)=>sum+Number(row.arbiter),0);
     penalty=Math.max(0,deposit-returned-bondFee);fee=Number(allocation.rows.filter(row=>contributionOwner(row.role,trade.maker_role)===role).reduce((sum,row)=>sum+row.arbiter,0n));
    }else returned=d.outcome?deposit:Math.max(0,deposit-fee);
   }
  }
  }catch{locked=contributed;complete=observedAny=false;spent=payout=returned=penalty=fee=0;txid=undefined;}
  const net=payout-spent;
  const createdAt=tradeEventTime(trade);
  const tradeStatus=!complete
   ? !observedAny?"Trade outcome unverified":locked?"Partial return observed. Remaining funds stay locked.":"Return observed. Waiting for compensation."
   : d.outcome==="withdrawal"?"Deposit returned"
   : d.outcome==="refund"?"Funds returned"
   : d.outcome==="early_refund"?penalty?"Penalty paid":compensation?.received?"Compensation received":"Funds returned"
   : d.outcome==="dispute"?"Dispute settled"
   : (role==="buyer"?"Bought Bitcoin":"Sold Bitcoin")+(fee?" · after fee":"");
  if(locked)rows.push({id:`trade:${trade.id}:locked`,kind:"Trade lock",tradeID:trade.id,eventSequence:trade.event_seq,direction:"out",amount:locked,status:"waiting",tradeStatus:"Awaiting settlement or return",createdAt});
  if(complete||txid)rows.push({id:`trade:${trade.id}`,kind:"Trade",tradeID:trade.id,eventSequence:trade.event_seq,txid,direction:net<0?"out":"in",amount:Math.abs(observedAny?net:0),net:observedAny?net:undefined,
    status:complete?"completed":"submitted",tradeStatus,createdAt:evidence.get(txid??"")?.createdAt??createdAt,
    breakdown:observedAny?{tradeAmount:Number(trade.principal_sats),principal,deposit,returned,penalty,fee,payout,compensation}:undefined});
 }
 return {rows,covered:bindings.covered};
}
