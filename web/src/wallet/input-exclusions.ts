import {collectIntents} from "@arkade-os/sdk";
import {getSwapLockedOutpoints,type AssetSwapRepository} from "@arkade-os/swap";
import type { ArkIntent, IntentRepository, Outpoint } from "@arkade-os/sdk";
import {selectedInputs, financialPSBT, type Submit, type PendingTx} from "./psbt";
import type {FinancialOperation,SubmitRecord} from "./financial";
import { hex } from "../protocol";
import {FinancialPending} from "./types";

// Apply the financial exception before merging outpoints. A second owner of
// the same input must keep its claim, even when it uses the same transaction ID.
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
const key=({txid,vout}:Outpoint)=>`${txid}:${vout}`;
function overlaps(points:Outpoint[],locked:Outpoint[]){
  const blocked=new Set(locked.map(key));
  return points.some(point=>blocked.has(key(point)));
}

type Journal={
  operations:{values():Iterable<FinancialOperation>};
  reservations:{inputs:Iterable<Outpoint>};
};
export type SharedIntents<T extends IntentRepository>=T&{
  financialLocks:(exceptFinancial?:string)=>Promise<Outpoint[]>;
};

export class InputExclusions {
  constructor(private readonly journal:()=>Journal|undefined,private readonly swaps?:AssetSwapRepository){}

  private retained(exceptFinancial?:string){
    const journal=this.journal();
    return reservedInputs(journal?.operations.values()??[],exceptFinancial,journal?.reservations.inputs);
  }

  private swapInputs(exceptAttempt?:string){
    return this.swaps?getSwapLockedOutpoints(this.swaps,exceptAttempt):[];
  }

  // SDK selection and delegation pass an SDK proof ID. Bitcoin dispute
  // recovery has a separate financial exception. Neither can lift a swap or
  // escrow claim. Keep returning known locks during partial archive restore.
  share<T extends IntentRepository>(repository:T):SharedIntents<T>{
    const locked=async(exceptIntent?:string,exceptFinancial?:string)=>{
      const native=await repository.getLockedVtxoOutpoints(exceptIntent);
      const swaps=await this.swapInputs();
      return [...native,...this.retained(exceptFinancial),...swaps];
    };
    return new Proxy(repository,{get(target,name){
      if(name==="getLockedVtxoOutpoints")return (id?:string)=>locked(id);
      if(name==="financialLocks")return (id?:string)=>locked(undefined,id);
      const value=Reflect.get(target,name,target);
      return typeof value==="function"?value.bind(target):value;
    }}) as SharedIntents<T>;
  }

  async checkSubmission(request:Submit,repository:IntentRepository|undefined,
    scope:"payment"|"swap"|"funding"|SubmitRecord|{publication?:string}){
    const points=selectedInputs(request).map(({txid,vout})=>({txid,vout}));
    await assertSdkOutpointsUnlocked(points,repository);
    const attempt=scope==="swap"?financialPSBT(request.signedArkTx).id:undefined;
    if(overlaps(points,await this.swapInputs(attempt)))
      throw new FinancialPending("These inputs belong to a saved Lightning attempt.");
    // A coordinator-approved payout already owns the escrow command and
    // can share its inputs with the retained recipient authorization. The
    // writer checks its exact replay. Native and swap claims still apply.
    const saved=typeof scope==="object"&&"stage" in scope?scope:undefined;
    if(saved?.protocol==="arket.market.v1"&&saved.payment?.trade)return;
    const exceptFinancial=scope==="funding"||saved?financialPSBT(request.signedArkTx).id:
      typeof scope==="object"&&"publication" in scope?scope.publication:undefined;
    this.checkRetained(points,exceptFinancial);
  }

  private checkRetained(points:Outpoint[],exceptFinancial?:string){
    if(overlaps(points,this.retained(exceptFinancial)))
      throw new Error("These funds belong to another saved operation. No new payment was sent.");
  }

  async ordinaryCoins<T extends Outpoint>(coins:T[],repository:IntentRepository|undefined){
    if(!repository)throw new Error("SDK intent storage is unavailable.");
    const blocked=new Set((await repository.getLockedVtxoOutpoints()).map(key));
    return coins.filter(coin=>!blocked.has(key(coin)));
  }

  // A swap owns its own pending response. Never let ordinary recovery consume
  // it, or use that recovery to bypass a retained marketplace reservation.
  async ordinaryPending(transactions:PendingTx[],repository:IntentRepository|undefined){
    const candidates=transactions.map(tx=>({tx,points:selectedInputs({signedArkTx:tx.finalArkTx,checkpointTxs:tx.signedCheckpointTxs})}));
    const swaps=await this.swapInputs();
    const ordinary=candidates.filter(({points})=>!overlaps(points,swaps));
    if(!ordinary.length)return [];
    const inputs=ordinary.flatMap(({points})=>points.map(({txid,vout})=>({txid,vout})));
    await assertSdkOutpointsUnlocked(inputs,repository);
    this.checkRetained(inputs);
    return ordinary.map(({tx})=>tx);
  }
}

// A registration is already present in the native repository by this point.
// Only its exact proof may be ignored, including on the post-persistence read.
export async function checkRegistration(repository:SharedIntents<IntentRepository>,saved:ArkIntent){
  if(overlaps(saved.proofInputs,await repository.getLockedVtxoOutpoints(saved.proofTxId)))
    throw new FinancialPending("These inputs are reserved by another saved operation.");
}

// The SDK deliberately treats exclusion-read failures as best effort. Effects
// must recheck the exact native settlement locks, including after a queue wait.
export async function assertSdkOutpointsUnlocked(points:Outpoint[],repository:IntentRepository|undefined){
  if(!repository)throw new Error("SDK intent storage is unavailable.");
  const intents=await collectIntents(repository, {containingInputs:points,states:["waiting_to_submit","waiting_for_batch","batch_in_progress","delegation_pending"]});
  if(intents.length)throw new FinancialPending("These inputs are reserved by a saved SDK settlement. No new effect was sent.");
}
