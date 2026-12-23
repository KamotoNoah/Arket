import type {TradeDetails} from "../trade/model";

// Exit delays use 512-second intervals. Show approximate days for long waits
// and keep minute precision near the end of a wallet recovery.
export function exitDuration(seconds:number):string {
 const minutes=Math.ceil(seconds/60);
 const hours=minutes>=1440?Math.round(seconds/3600):Math.floor(minutes/60);
 const parts=hours>=24
  ? [[Math.floor(hours/24),"day"],[hours%24,"hour"]] as const
  : [[hours,"hour"],[minutes%60,"minute"]] as const;
 return parts.filter(([n])=>n>0).map(([n,unit])=>`${n} ${unit}${n===1?"":"s"}`).join(" ")||"0 minutes";
}

export function escrowWait(delay:number) {
 return `Once both escrow outputs confirm, the required wait is about ${exitDuration(delay)}. The payout then needs its own confirmation.`;
}

export function exitSequence(steps:number) {
 if(steps===1)return "Only the payout step is needed.";
 const start=steps===2?"The first step moves":`The first ${steps-1} steps move`;
 return `${start} escrow on-chain. Each step needs confirmation, which can take hours. The last step pays the ruling.`;
}

type Progress=NonNullable<NonNullable<TradeDetails["bitcoin"]>["progress"]>;

export function exitProgress(progress:Progress|undefined,delay:number,locks:readonly {txid:string}[]) {
 const step=progress?`Step ${progress.step} of ${progress.total} · `:"";
 const status=(title:string,message:string,link="View transaction",paused=false)=>({title:step+title,message,link,paused});
 switch(progress?.stage){
  case "unknown_spender":
   return status("Exit paused","An output needed for this step was already spent. The coordinator couldn’t identify which transaction spent it. Don’t send more money. Keep the trade ID and transaction link for review.","View original transaction",true);
  case "conflict":
   return status("Exit paused","Another transaction spent an output needed for this step. Don’t send more money. Keep the trade ID and transaction link for review.","View conflicting transaction",true);
  case "fee":
   return status("Waiting for lower fees","Network fees exceed the approved rate. This can take hours or days. The coordinator will retry without increasing the rate.");
  case "delay":
   return status("Waiting for the escrow delay",escrowWait(delay),"View escrow transaction");
  case "checking":
   return status("Checking earlier transactions","The coordinator is checking which steps have confirmed before continuing.");
  case "confirming":
   // Even at the last step the broadcaster may be rechecking an escrow lock.
   if(progress.step===progress.total&&!locks.some(lock=>lock.txid===progress.txid))
    return status("Confirming the payout","The final payment is on the network. Waiting for the payment and its network fee to confirm.");
   return status("Moving escrow on-chain",`Each step needs confirmation before the next can start. This can take hours. ${escrowWait(delay)}`);
  default:
   return status("Waiting for an update",escrowWait(delay));
 }
}
