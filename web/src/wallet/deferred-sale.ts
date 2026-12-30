import type {FinancialOperation,SubmitRecord} from "./financial";
import {details} from "../trade/model";
import {spendableSaleSats} from "../trade/terms";

// Only an observed, privately approved deposit can schedule a later transfer.
// Ordinary listings, balance refreshes and transport retries never create consent.
export function deferredSales(
  enqueue:(work:()=>Promise<void>)=>Promise<boolean>,
  prepare:(bond:string,record:SubmitRecord)=>Promise<"done"|"wait">,
){
  type Sale={record:SubmitRecord;amount:bigint;until:number;checked?:number;retryAt:number};
  const pending=new Map<string,Sale>();
  const decisions=new Map<string,"recheck"|"finished"|"filled">();
  let balance:bigint|undefined,revision=0,fill=0,active=false,closed=false,retry:ReturnType<typeof setTimeout>|undefined;
  function consider(operation:FinancialOperation,reason:"observation"|"fill"|"restore"){
    const {id,status}=operation,decision=decisions.get(id);
    if(closed||pending.has(id)||decision==="filled"||decision==="finished"&&reason!=="fill")return;
    if(status!=="observed"&&status!=="uncertain")return;
    const record=operation.stages.get("submit");
    if(record?.stage!=="submit"||!record.funding?.offlinePairing||record.funding.snapshot.maker_role!=="seller")return;
    if(!record.funding.deferSale&&reason==="observation"&&decision!=="recheck")return;
    const until=details(record.funding.snapshot).latestMatchAt*1000;
    if(!Number.isFinite(until)||until<=Date.now())return;
    // A verified fill and the journal's observation can arrive in either
    // order. Remember only existing siblings, never a future publication.
    if(status==="uncertain"||reason==="restore"){
      decisions.set(id,"recheck");
      return;
    }
    pending.set(id,{record,until,amount:spendableSaleSats(record.funding.offlinePairing.limitSats),retryAt:0});
    if(reason==="observation")wake();
  }
  function wake(available?:string){
    if(available!==undefined&&BigInt(available)!==balance){balance=BigInt(available);revision++;}
    if(closed||active||balance===undefined||!pending.size)return;
    clearTimeout(retry);
    const amount=balance,version=revision,observedFill=fill,now=Date.now();
    let next=Infinity;
    for(const [id,sale] of pending){
      if(now>=sale.until){pending.delete(id);continue;}
      if(sale.amount>amount||sale.checked===version)continue;
      if(sale.retryAt>now){next=Math.min(next,sale.retryAt);continue;}
      active=true;
      // Yield between offers so foreground work and new balance observations win.
      void enqueue(async()=>{
        if(closed||Date.now()>=sale.until||version!==revision)return;
        const result=await prepare(id,sale.record);
        if(closed||fill!==observedFill)return;
        if(result==="wait"){sale.checked=version;return;}
        pending.delete(id);
        decisions.set(id,"finished");
      }).then(admitted=>{
        active=false;
        if(admitted)wake();
      },()=>{
        active=false;
        // A busy writer for one offer must not stall another seller approval.
        sale.retryAt=Date.now()+30000;
        wake();
      });
      return;
    }
    if(next!==Infinity)retry=setTimeout(wake,next-now);
  }
  return {
    wake,
    observe(operation:FinancialOperation){if(operation.status==="observed")consider(operation,"observation");},
    // Coordinator recovery can import a deposit after the fill scan. Wait
    // for the wallet to finish admission and publish its observations.
    restored(operation:FinancialOperation){if(fill)consider(operation,"restore");},
    afterSale(operations:Iterable<FinancialOperation>,winner:string){
      if(closed||decisions.get(winner)==="filled")return;
      revision++;fill++;
      decisions.set(winner,"filled");
      pending.delete(winner);
      for(const op of operations)consider(op,"fill");
      wake();
    },
    // Renewals can replace short-lived coins without changing the balance.
    coinsChanged(){revision++;},
    close(){closed=true;clearTimeout(retry);pending.clear();decisions.clear();},
  };
}
