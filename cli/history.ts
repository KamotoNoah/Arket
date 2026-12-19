import type {Snapshot,Trade} from "../web/src/protocol";
import {tradeActivity,tradeActivityBindings} from "../web/src/trade/activity";
import {request} from "../web/src/trade/client";
import {roleOf,verifyTradeConsent} from "../web/src/trade/model";
import {activityCursor,activityPage} from "../web/src/wallet/activity";
import {activityOrder} from "../web/src/wallet/activity-presentation";
import {wallet} from "../web/src/wallet/client";
import type {WalletState} from "../web/src/wallet/types";
import {participantPage} from "./market";

export async function history(s:WalletState,before?:string){
  if(!s.accountID||!s.sessionActor)throw new Error("Unlock a wallet to read its activity.");
  // Recent trades have independent account authorization, including on a
  // restored wallet that has not yet recovered every local trade membership.
  const [active,recent]=await Promise.all([
    participantPage({},s.sessionActor).catch(()=>undefined),
    request<Snapshot>("snapshot",{recent:true}).catch(()=>undefined),
  ]);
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
  const {txids,spends}=tradeActivityBindings(owned);
  const input={account:s.accountID,before,ids:[],tradeTxids:txids,tradeSpends:spends};
  let page=(await wallet.activity({...input,refresh:!before})).activity;
  if(!page)throw new Error("Wallet activity is unavailable.");
  // The worker verifies outgoing escrow spends asynchronously. Give local
  // evidence a chance to arrive before this one-shot browser closes.
  if(spends.some(spend=>!page?.observedTransactions?.some(tx=>tx.id===spend.id))){
    await new Promise(resolve=>setTimeout(resolve,250));
    page=(await wallet.activity(input)).activity??page;
  }
  const projection=tradeActivity(owned,t=>actors.get(t.id),page.observedTransactions??[]);
  // A CLI caller does not carry the web UI's set of already visible row IDs.
  // Bound each merged page by the last fetched SDK row so the next cursor can
  // neither loop back to the head nor skip unseen payments behind a trade.
  const last=page.items.at(-1);
  const end=last&&page.next&&page.items.length===50?activityCursor(last):undefined;
  const rows=page.items.filter(row=>!row.txid||!projection.covered.has(row.txid));
  for(const row of projection.rows){
    const key=activityCursor(row);
    if((!before||key<before)&&(!end||key>=end))rows.push(row);
  }
  const merged=activityPage(rows);
  return {items:merged.items.sort(activityOrder),next:merged.next??end,
    ...(partial?{partial:true,notice:"Some trade details are unavailable. Wallet activity may show ungrouped transfers."}:{})};
}
