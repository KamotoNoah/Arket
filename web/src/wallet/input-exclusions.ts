import {collectIntents} from "@arkade-os/sdk";
import type { IntentRepository, Outpoint } from "@arkade-os/sdk";
import {selectedInputs, financialPSBT, type Submit} from "./psbt";
import {type FinancialOperation} from "./financial";
import { hex } from "../protocol";
import {FinancialPending} from "./types";

// The SDK's public intent repository is its selection boundary. Merge Arket's
// immutable financial reservations here; do not create synthetic SDK intents.
export function reservedInputs(operations: Iterable<FinancialOperation>, except?: string,retained:Iterable<Outpoint>=[]): Outpoint[] {
  const points = new Map([...retained].map(input=>[`${input.txid}:${input.vout}`,input]));
  const sales=new Set<string>(),spent=new Set<string>();
  for (const operation of operations) {
    if(operation.status!=="refused"&&operation.id!==except&&operation.saleUntil&&operation.saleUntil*1000>Date.now())sales.add(operation.id);
    const receipt=operation.stages.get("observed");
    if(receipt?.stage==="observed"&&receipt.spentSale)spent.add(receipt.spentSale);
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
  for(const txid of sales)if(!spent.has(txid))points.set(`${txid}:1`,{txid,vout:1});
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
