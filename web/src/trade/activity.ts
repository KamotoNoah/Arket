import {makerPenalty,details,roleOf,binding,participant,rulingBundle,rulingUsesBitcoin} from "./model";
import {hex,type Trade} from "../protocol";
import {ArkAddress} from "@arkade-os/sdk";
import type {Payout} from "./model";
import type {WalletActivity} from "../wallet/activity";
import {financialPSBT} from "../wallet/psbt";
import {allocateContributions} from "./terms";

// Read the exact bound outputs, rather than rebuilding a financial plan just
// to display its observation. Dispatch still uses the SDK's full verification.
function received(trade:Trade,payout:Payout,role:"buyer"|"seller",d=details(trade)){
 const script=hex(ArkAddress.decode(participant(trade,role,d).address).pkScript),tx=financialPSBT(payout.signedArkTx);
 let amount=0;for(let i=0;i<tx.outputsLength;i++){const out=tx.getOutput(i);if(out.script&&hex(out.script)===script)amount+=Number(out.amount??0n);}
 if(!Number.isSafeInteger(amount)||amount<0)throw new Error("Invalid observed trade amount.");return amount;
}
const submittedPayout=(trade:Trade,d=details(trade))=>{if(d.outcome==="dispute"&&rulingUsesBitcoin(trade,d))return;return d.released??(d.outcome==="dispute"&&d.executor&&d.rulingSelection?rulingBundle(trade,d):undefined);};
export type TradeSpend={id:string;trade:string;inputs:{txid:string;vout:number;script:string;spender:string}[]};
type CachedTradeBinding={raw:string;parsed:import("./model").TradeDetails;covered:string[];ids:string[];spends:TradeSpend[]};
const bindingCache=new WeakMap<Trade,CachedTradeBinding>();
function inspectTradeBindings(trade:Trade):CachedTradeBinding|undefined{
 if(!trade.details)return undefined;
 const existing=bindingCache.get(trade);
 if(existing&&existing.raw===trade.details)return existing;
 const parsed=details(trade),covered:string[]=[],ids:string[]=[],spends:TradeSpend[]=[];
 try{
  for(const lock of parsed.locks)covered.push(lock.txid);
  if(parsed.pairingConsent){const saved=JSON.parse(parsed.pairingConsent.command.payload),p=saved.payout;if(p)covered.push(financialPSBT(p.signedArkTx).id);for(const lock of saved.locks??[])covered.push(lock.txid);}
  const candidates=parsed.earlyCancellation?Object.values(parsed.earlyCancellation.returns).filter(leg=>!leg.batch).map(leg=>leg.payout):parsed.outcome==="pairing"?[]:[submittedPayout(trade,parsed)].filter(value=>!!value);
  for(const leg of Object.values(parsed.earlyCancellation?.returns??{})){
    if(leg.batch&&leg.observed){covered.push(leg.observed);ids.push(leg.observed);}
  }
  for(const payout of candidates){const id=financialPSBT(payout.signedArkTx).id;covered.push(id);ids.push(id);
   const checkpoints=payout.checkpointTxs.map(financialPSBT);
   spends.push({id,trade:trade.id,inputs:checkpoints.map(tx=>{const input=tx.getInput(0);return {txid:hex(input.txid??new Uint8Array()),vout:input.index!,script:hex(input.witnessUtxo?.script??new Uint8Array()),spender:tx.id};})});
  }
 }catch{/* Unsupported retained evidence has no executable display outcome. */}
 const entry:CachedTradeBinding={raw:trade.details,parsed,covered,ids,spends};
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
  const d=entry.parsed,own=d.locks.filter(lock=>binding(trade,lock.role,d).owner===role);
  const contributed=own.reduce((sum,lock)=>sum+lock.value,0);
  let locked=contributed,spent=0,payout=0,returned=0,penalty=0,fee=0,complete=false,observedAny=false,txid:string|undefined;
  const deposit=own.filter(lock=>lock.role!=="principal").reduce((sum,lock)=>sum+lock.value,0),principal=own.filter(lock=>lock.role==="principal").reduce((sum,lock)=>sum+lock.value,0);
  try{
  if(d.earlyCancellation){
   let unresolved=false;
   for(const [owner,leg]of Object.entries(d.earlyCancellation.returns)){
    if(leg.batch&&owner!==actor)continue;
    const id=leg.batch?leg.observed:financialPSBT(leg.payout.signedArkTx).id,amount=leg.batch?contributed:received(trade,leg.payout,role,d);
    if(!id){unresolved=true;continue;}
    if(owner!==actor&&!amount)continue;
    txid??=id;
    if(!evidence.has(id)){unresolved=true;continue;}
    payout+=amount;observedAny=true;txid=id;
    if(owner===actor){spent=contributed;locked=0;const cancelled=d.earlyCancellation.consent.command.actor===actor;penalty=cancelled&&!d.earlyCancellation.makerTimeout&&!d.earlyCancellation.sellerDefault?(actor===trade.maker?Number(makerPenalty(trade)):deposit):0;returned=deposit-penalty;}
   }
   complete=observedAny&&!unresolved&&locked===0;
  }else{
   txid=bindings.settlements.get(trade.id)?.[0];complete=!!txid&&evidence.has(txid);
   if(complete){
    observedAny=true;spent=contributed;
    payout=received(trade,submittedPayout(trade,d)!,role,d);locked=0;
    fee=d.outcome?0:Number(role===trade.maker_role?trade.maker_fee_sats:trade.taker_fee_sats);
    if(d.outcome==="dispute"&&d.allocation){
     const allocation=allocateContributions(d.locks,d.allocation);
     returned=allocation.rows.filter(row=>row.role!=="principal"&&binding(trade,row.role,d).owner===role).reduce((sum,row)=>sum+Number(row[role]),0);
     const bondFee=allocation.rows.filter(row=>row.role!=="principal"&&binding(trade,row.role,d).owner===role).reduce((sum,row)=>sum+Number(row.arbiter),0);
     penalty=Math.max(0,deposit-returned-bondFee);fee=Number(allocation.rows.filter(row=>binding(trade,row.role,d).owner===role).reduce((sum,row)=>sum+row.arbiter,0n));
    }else returned=d.outcome?deposit:Math.max(0,deposit-fee);
   }
  }
  }catch{locked=contributed;complete=observedAny=false;spent=payout=returned=penalty=fee=0;txid=undefined;}
  const net=payout-spent;
  const createdAt=trade.event_at?Date.parse(trade.event_at):undefined;
  if(locked)rows.push({id:`trade:${trade.id}:locked`,kind:"Trade lock",tradeID:trade.id,eventSequence:trade.event_seq,direction:"out",amount:locked,status:"waiting",tradeStatus:"Awaiting settlement or return",createdAt});
  if(complete||txid)rows.push({id:`trade:${trade.id}`,kind:"Trade",tradeID:trade.id,eventSequence:trade.event_seq,txid,direction:net<0?"out":"in",amount:Math.abs(observedAny?net:0),net:observedAny?net:undefined,
    status:complete?"completed":"submitted",tradeStatus:complete?"Trade settled":observedAny?"Partial return observed. Remaining funds stay locked.":"Trade outcome unverified",createdAt:evidence.get(txid??"")?.createdAt??createdAt,
    breakdown:observedAny?{tradeAmount:Number(trade.principal_sats),principal,deposit,returned,penalty,fee,payout}:undefined});
 }
 return {rows,covered:bindings.covered};
}