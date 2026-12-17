import {P2A} from "@arkade-os/sdk";
import {hex} from "../protocol";
import {rawTx} from "./psbt";
import type {RecoveryRecord} from "./recovery";
import {recoveryDigest} from "./recovery";

export const bitcoinJournalEntity=(packageID:string,parent:string)=>`bitcoin:${recoveryDigest({packageID,parent})}`;
export type BitcoinBroadcast={kind:"bitcoin-broadcast";outpoint:string;packageID:string;parent:string;child:string;fee:number;feeRate:number;destination:string;sponsorship?:true;
 budget?:{id:string;limit:number}};

export function validateBitcoinBroadcast(value:BitcoinBroadcast){
 const parent=rawTx(value.parent),child=rawTx(value.child),inputs=Array.from({length:child.inputsLength},(_,i)=>child.getInput(i));
 if(value.kind!=="bitcoin-broadcast"||value.sponsorship!==undefined&&value.sponsorship!==true||!/^([a-f0-9]{64}):[0-9]+$/.test(value.outpoint)||!/^[a-f0-9]{64}$/.test(value.packageID)||
  !Number.isSafeInteger(value.fee)||value.fee<1||!Number.isFinite(value.feeRate)||value.feeRate<1||child.inputsLength<2||child.inputsLength>100||child.outputsLength!==1||
  new Set(inputs.map(input=>`${input.txid&&hex(input.txid)}:${input.index}`)).size!==inputs.length||
  !inputs[0].txid||hex(inputs[0].txid)!==parent.id||inputs[0].index===undefined||hex(parent.getOutput(inputs[0].index!).script!)!==hex(P2A.script)||!value.destination||
  value.budget&&(!/^[a-f0-9]{64}$/.test(value.budget.id)||!Number.isSafeInteger(value.budget.limit)||value.budget.limit<1))
  throw new Error("Bitcoin recovery fee journal is invalid.");
 return {value,parent,child};
}
export function validateBitcoinRecord(entity:string,record:RecoveryRecord,destination:string){
 const fee=validateBitcoinBroadcast(record.payload as BitcoinBroadcast);
 if(record.revision!==1||record.parent!==null||entity!==bitcoinJournalEntity(fee.value.packageID,fee.parent.id)||fee.value.destination!==destination)
  throw new Error("Bitcoin recovery journal binding differs.");
 return fee;
}
export function validateBitcoinRecords(records:Map<string,{record:RecoveryRecord}>,destination:string){
 for(const [entity,{record}]of records)if(entity.startsWith("bitcoin:"))validateBitcoinRecord(entity,record,destination);
}
