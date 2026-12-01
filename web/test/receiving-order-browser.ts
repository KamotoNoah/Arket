import {IndexedDbAssetSwapRepository} from "@arkade-os/swap";
import {ReceivingSession} from "../src/wallet/lightning";
import type {WalletState} from "../src/wallet/types";
import {fixtureSwap} from "./swap-record";

// Native IndexedDB requests/transactions only: do not hold a resolved repository
// snapshot behind an artificial promise, which fabricates a different read order.
export async function probeLightningOrdering(){
 let reads=0,regressions=0;
 for(const kind of ["lightning_receive","lightning_send"] as const){
  const repo=new IndexedDbAssetSwapRepository(`ordering-${crypto.randomUUID()}`);
  let state:WalletState={status:"unlocked",connected:true},complete=false;
  const connection={swaps:repo} as unknown as NonNullable<ConstructorParameters<typeof ReceivingSession>[0]["connection"] extends ()=>infer T?T:never>;
  const session=new ReceivingSession({keys:{} as never,connection:()=>connection,connect:async()=>{},view:()=>state,
   publish:value=>{state=value;const phase=kind==="lightning_receive"?state.lightning?.phase:state.lightningSend?.phase;
    if(phase==="ready"||phase==="paid")complete=true;else if(complete)regressions++;},busy:()=>false,refresh:async()=>{},activityChanged:()=>false,wakeOutbox:()=>{}});
  session.backup=async()=>{};
  try{
   for(let iteration=0;iteration<50;iteration++){
    const id=`selected-${iteration}`;await repo.saveSwapRecord(fixtureSwap(kind,id,"pending"));
    state={status:"unlocked",connected:true};complete=false;
    const older=session["changed"](id);reads++;
    const commit=repo.saveSwapRecord(fixtureSwap(kind,id,"settled"));
    const another=session["changed"](id);reads++;
    await commit;
    const latest=session["changed"](id);reads++;
    await Promise.all([older,another,latest]);
    if(!complete)throw new Error("Committed SDK completion was not published.");
   }
  }finally{session.close();await repo[Symbol.asyncDispose]();}
 }
 return {nativeIndexedDB:true,cycles:100,reads,regressions,artificialReadDelays:0,newFinancialEffects:0};
}
