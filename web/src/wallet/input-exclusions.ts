import {collectIntents} from "@arkade-os/sdk";
import type { IntentRepository, Outpoint } from "@arkade-os/sdk";
import {selectedInputs, financialPSBT, type Submit} from "./psbt";
import {type FinancialOperation} from "./financial";
import { hex } from "../protocol";
import {FinancialPending} from "./types";

// SDK 0.5 moved intents to its version-1 batches database. The former shared
// database can be version 5 and cannot be opened by that repository. Read only
// its public input bindings; never import, resume, rewrite or clear old intents.
export async function retainedIntentInputs(name:string):Promise<Outpoint[]>{
  const db=await new Promise<IDBDatabase|undefined>((resolve,reject)=>{
    let absent=false;
    const request=indexedDB.open(name);
    request.onupgradeneeded=()=>{absent=true;request.transaction!.abort();};
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>absent?resolve(undefined):reject(new FinancialPending("Saved batch input reservations could not be read. Retain the original browser records."));
  });
  if(!db)return [];
  try{
    if(!db.objectStoreNames.contains("intents"))return [];
    return await new Promise<Outpoint[]>((resolve,reject)=>{
      const tx=db.transaction("intents","readonly"),points:Outpoint[]=[];
      const cursor=tx.objectStore("intents").openCursor();
      cursor.onsuccess=()=>{
        const row=cursor.result;
        if(!row)return;
        const inputs=row.value.intentVtxos;
        if(!Array.isArray(inputs)||!inputs.length||inputs.some(input=>
          !/^[0-9a-f]{64}$/.test(input?.txid)||!Number.isSafeInteger(input.vout)||input.vout<0)){
          tx.abort();return;
        }
        points.push(...inputs.map(({txid,vout})=>({txid,vout})));row.continue();
      };
      tx.oncomplete=()=>resolve(points);
      tx.onerror=tx.onabort=()=>reject(new FinancialPending("Saved batch input bindings are incomplete. Retain the original records; no replacement may use those funds."));
    });
  }finally{db.close();}
}

// The SDK's public intent repository is its selection boundary. Merge Arket's
// immutable financial reservations here; do not create synthetic SDK intents.
export function reservedInputs(operations: Iterable<FinancialOperation>, except?: string,retained:Iterable<Outpoint>=[]): Outpoint[] {
  const points = new Map([...retained].map(input=>[`${input.txid}:${input.vout}`,input]));
  for (const operation of operations) {
    if (operation.id === except || operation.status !== "uncertain") continue;
    const submit = operation.stages.get("submit"), boarding = operation.stages.get("boarding");
    let inputs:Outpoint[]=[];
    if(submit?.stage==="submit")inputs=selectedInputs(submit.request).map(({txid,vout})=>({txid,vout}));
    else if(boarding?.stage==="boarding"){
      const proof=financialPSBT(boarding.request.intent.proof);
      // Input zero carries the SDK's signed intent message, not wallet funds.
      for(let index=1;index<proof.inputsLength;index++){
        const input=proof.getInput(index);
        if(input.txid&&input.index!==undefined)inputs.push({txid:hex(input.txid),vout:input.index});
      }
    }
    if (!inputs.length) throw new Error("Financial saved operation inputs cannot be established. Payments remain paused.");
    for (const input of inputs) points.set(`${input.txid}:${input.vout}`,input);
  }
  return [...points.values()];
}
export function sharedIntentRepository<T extends IntentRepository>(repository: T, operations:()=>Iterable<FinancialOperation>,swaps?:()=>Promise<Outpoint[]>): T&{getLockedVtxoOutpoints(exceptIntentTxId?:string,exceptFinancial?:string):Promise<Outpoint[]>} {
  return new Proxy(repository,{get(target,name){
    if(name==="getLockedVtxoOutpoints")return async(exceptIntentTxId?:string,exceptFinancial?:string)=>[
      ...await target.getLockedVtxoOutpoints(exceptIntentTxId),...reservedInputs(operations(),exceptFinancial),...await swaps?.()??[],
    ];
    const value=Reflect.get(target,name,target);
    return typeof value==="function"?value.bind(target):value;
  }});
}
export function assertUnreserved(request:Submit, operations:Iterable<FinancialOperation>, id?:string,retained?:Iterable<Outpoint>) {
  const blocked=new Set(reservedInputs(operations,id,retained).map(input=>`${input.txid}:${input.vout}`));
  if(selectedInputs(request).some(input=>blocked.has(`${input.txid}:${input.vout}`)))
    throw new Error("These funds belong to another saved operation. No new payment was sent.");
}

// The SDK deliberately treats exclusion-read failures as best effort. Effects
// must recheck the exact native settlement locks, including after a queue wait.
export async function assertSdkInputsUnlocked(request:Submit,repository:IntentRepository){
  const points=selectedInputs(request).map(({txid,vout})=>({txid,vout}));
  await assertSdkOutpointsUnlocked(points,repository);
}
export async function assertSdkOutpointsUnlocked(points:Outpoint[],repository:IntentRepository){
  const intents=await collectIntents(repository, {containingInputs:points,states:["waiting_to_submit","waiting_for_batch","batch_in_progress","delegation_pending"]});
  if(intents.length)throw new FinancialPending("These inputs are reserved by a saved SDK settlement. No new effect was sent.");
}
