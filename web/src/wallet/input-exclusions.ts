import {TradeValidationError} from "../protocol";
import {getSwapLockedOutpoints,type AssetSwapRepository} from "@arkade-os/swap/repositories/indexedDB";
import {hasPendingBatchInput,type BatchRegistration,type BatchRegistrationRepository,type Outpoint} from "@arkade-os/sdk";
import {parseSubmit, type PendingTx} from "./psbt";
import type {FinancialOperation,SubmitRecord} from "./financial";
import type {SellerPairingReplay} from "./escrow-reservations";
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
    const submit=operation.stages.get("submit");
    const inputs=submit?.stage==="submit"?parseSubmit(submit.request).inputs:[];
    if (!inputs.length) throw new Error("Financial saved operation inputs cannot be established. Payments remain paused.");
    for (const {txid,vout} of inputs) points.set(`${txid}:${vout}`,{txid,vout});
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
  reservations:{inputs:Iterable<Outpoint>;inputsForExit?(replay:SellerPairingReplay):Iterable<Outpoint>};
};
export type FinancialLocks=(exceptFinancial?:string,replay?:SellerPairingReplay)=>Promise<Outpoint[]>;
export type SharedIntents<T extends BatchRegistrationRepository>=T&{
  financialLocks:FinancialLocks;
};

export class InputExclusions {
  constructor(private readonly journal:()=>Journal|undefined,private readonly swaps?:AssetSwapRepository){}

  private retained(exceptFinancial?:string,replay?:SellerPairingReplay){
    const journal=this.journal();
    const escrow=journal?.reservations;
    const points=replay&&escrow?.inputsForExit?escrow.inputsForExit(replay):escrow?.inputs;
    return reservedInputs(journal?.operations.values()??[],exceptFinancial,points);
  }

  private swapInputs(exceptAttempt?:string){
    return this.swaps?getSwapLockedOutpoints(this.swaps,exceptAttempt):[];
  }

  // SDK selection may exclude its own proof ID. Dispute replay is scoped
  // separately to the financial and escrow owners, never native or swap locks.
  share<T extends BatchRegistrationRepository>(repository:T):SharedIntents<T>{
    const locked=async(exceptIntent?:string,exceptFinancial?:string,replay?:SellerPairingReplay)=>{
      const native=await repository.getLockedVtxoOutpoints(exceptIntent);
      const swaps=await this.swapInputs();
      return [...native,...this.retained(exceptFinancial,replay),...swaps];
    };
    return new Proxy(repository,{get(target,name){
      if(name==="getLockedVtxoOutpoints")return (id?:string)=>locked(id);
      if(name==="financialLocks")return (id?:string,replay?:SellerPairingReplay)=>locked(undefined,id,replay);
      const value=Reflect.get(target,name,target);
      return typeof value==="function"?value.bind(target):value;
    }}) as SharedIntents<T>;
  }

  async checkSubmission({tx,inputs}:ReturnType<typeof parseSubmit>,repository:BatchRegistrationRepository|undefined,
    scope:"payment"|"swap"|"funding"|SubmitRecord|{publication?:string}){
    const points=inputs.map(({txid,vout})=>({txid,vout}));
    await assertSdkOutpointsUnlocked(points,repository);
    const attempt=scope==="swap"?tx.id:undefined;
    if(overlaps(points,await this.swapInputs(attempt)))
      throw new FinancialPending("These inputs belong to a saved Lightning attempt.");
    // A coordinator-approved payout already owns the escrow command and
    // can share its inputs with the retained recipient authorization. The
    // writer checks its exact replay. Native and swap claims still apply.
    const saved=typeof scope==="object"&&"stage" in scope?scope:undefined;
    if(saved?.protocol==="arket.market.v1"&&saved.payment)return;
    const exceptFinancial=scope==="funding"||saved?tx.id:
      typeof scope==="object"&&"publication" in scope?scope.publication:undefined;
    this.checkRetained(points,exceptFinancial);
  }

  private checkRetained(points:Outpoint[],exceptFinancial?:string){
    if(overlaps(points,this.retained(exceptFinancial)))
      throw new TradeValidationError("These funds belong to another saved operation. No new payment was sent.");
  }

  async ordinaryCoins<T extends Outpoint>(coins:T[],repository:BatchRegistrationRepository|undefined){
    if(!repository)throw new TradeValidationError("SDK intent storage is unavailable.");
    const blocked=new Set((await repository.getLockedVtxoOutpoints()).map(key));
    return coins.filter(coin=>!blocked.has(key(coin)));
  }

  // A swap owns its own pending response. Never let ordinary recovery consume
  // it, or use that recovery to bypass a retained marketplace reservation.
  async ordinaryPending(transactions:PendingTx[],repository:BatchRegistrationRepository|undefined){
    const candidates=transactions.map(tx=>({tx,points:parseSubmit({signedArkTx:tx.finalArkTx,checkpointTxs:tx.signedCheckpointTxs}).inputs}));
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
export async function checkRegistration(repository:SharedIntents<BatchRegistrationRepository>,saved:BatchRegistration){
  if(overlaps(saved.proofInputs,await repository.getLockedVtxoOutpoints(saved.proofTxId)))
    throw new FinancialPending("These inputs are reserved by another saved operation.");
}

// The SDK deliberately treats exclusion-read failures as best effort. Effects
// must recheck the exact native settlement locks, including after a queue wait.
export async function assertSdkOutpointsUnlocked(points:Outpoint[],repository:BatchRegistrationRepository|undefined){
  if(!repository)throw new TradeValidationError("SDK intent storage is unavailable.");
  if(await hasPendingBatchInput(repository,points))throw new FinancialPending("These inputs are reserved by a saved SDK settlement. No new effect was sent.");
}
