import {TradeValidationError,type Trade} from "../protocol";
import {details,type TradeDetails} from "../trade/model";
import type {FinancialJournal} from "./financial";

// Only receipts and reads from the wallet's authenticated channel, or saved
// financial approvals, establish a fee destination. A copy from the UI can
// compare against those terms but cannot choose the platform's receiver.
export function tradeFees(journal?:FinancialJournal){
  const approved=new Map<string,string|null>();
  const imported=new Set<string>();
  const scope=(id:string,d:TradeDetails)=>JSON.stringify([id,d.generation]);
  const terms=(d:TradeDetails)=>JSON.stringify([d.feeIndex,d.feeKey,d.feeAddress]);
  const changed=()=>new TradeValidationError("The platform fee destination changed. Reopen the trade to check its terms.");
  // Recovery can add immutable submissions after the session opens. A
  // conflicting record blocks only its generation, never another offer.
  function importApprovals(){
    const operations=journal?.operations;
    if(!operations||operations.size===imported.size)return;
    for(const [id,operation] of operations){
      if(imported.has(id))continue;
      const submit=operation.stages.get("submit");
      if(submit?.stage!=="submit")continue;
      const trade=submit.funding?submit.funding.snapshot:submit.payment.snapshot,d=details(trade);
      const key=scope(trade.id,d),destination=terms(d),prior=approved.get(key);
      approved.set(key,prior===undefined||prior===destination?destination:null);
      imported.add(id);
    }
  }
  function check(id:string,d:TradeDetails){
    importApprovals();
    const saved=approved.get(scope(id,d));
    if(saved!==undefined&&saved!==terms(d))throw changed();
    return saved!==undefined;
  }
  function observe(trade:Trade){
    const d=details(trade);
    if(!check(trade.id,d))approved.set(scope(trade.id,d),terms(d));
    return d;
  }
  async function confirm(trade:Trade,d:TradeDetails,read:()=>Promise<Trade>){
    // verifyTradeConsent already verified the configured default. Even this
    // route must agree with an existing indexed or unindexed approval.
    if(check(trade.id,d)||d.feeIndex===undefined)return;
    // A cold restore can have only a membership and a cached room.
    const current=await read();
    if(current.id!==trade.id||details(current).generation!==d.generation)throw changed();
    observe(current);
    check(trade.id,d);
  }
  return {check,observe,confirm};
}
