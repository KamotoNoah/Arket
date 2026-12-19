import type {Snapshot,Trade} from "../web/src/protocol";
import {request} from "../web/src/trade/client";
import {roleOf,verifyTradeConsent} from "../web/src/trade/model";
import {activityHistory} from "../web/src/wallet/activity";
import {wallet} from "../web/src/wallet/client";
import type {WalletState} from "../web/src/wallet/types";
import {participantPage} from "./market";

export async function history(s:WalletState,before?:string){
  if(!s.accountID||!s.sessionActor)throw new Error("Unlock a wallet to read its activity.");
  // Recent trades have independent account authorization, including on a
  // restored wallet that has not yet recovered every local trade membership.
  const receipts=request<Snapshot>("snapshot",{recent:true}).catch(()=>undefined);
  const [active,recent]=await Promise.all([participantPage({},s.sessionActor,receipts).catch(()=>undefined),receipts]);
  let partial=!active||!!active.next||!!active.partial||!recent;
  const actors=active?.actors??new Map<string,string>();
  const trades=new Map(active?.trades.map(t=>[t.id,t]));
  for(const t of recent?.trades??[]){
    if(BigInt(t.revision)>=BigInt(trades.get(t.id)?.revision??0))trades.set(t.id,t);
  }
  const owned:Trade[]=[];
  for(const t of trades.values()){
    try{
      const actor=actors.get(t.id)??(await wallet.tradeIdentity(t.id)).actor;
      if(roleOf(t,actor)){
        verifyTradeConsent(t);
        actors.set(t.id,actor);
        owned.push(t);
        continue;
      }
    }catch{/* Preserve the underlying SDK row. */}
    partial=true;
  }
  const page=await activityHistory(wallet.activity,s.accountID,owned,t=>actors.get(t.id),before);
  return {...page,
    ...(partial?{partial:true,notice:"Some trade details are unavailable. Wallet activity may show ungrouped transfers."}:{})};
}
