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
  const pending=new Map<string,Sale>(),finished=new Set<string>();
  let balance:bigint|undefined,revision=0,active=false,closed=false,retry:ReturnType<typeof setTimeout>|undefined;
  function observe(operation:FinancialOperation){
    if(closed||operation.status!=="observed"||pending.has(operation.id)||finished.has(operation.id))return;
    const record=operation.stages.get("submit");
    if(record?.stage!=="submit"||!record.funding?.deferSale||!record.funding.offlinePairing)return;
    const until=details(record.funding.snapshot).latestMatchAt*1000;
    if(!Number.isFinite(until)||until<=Date.now())return;
    pending.set(operation.id,{record,until,amount:spendableSaleSats(record.funding.offlinePairing.limitSats),retryAt:0});
    wake();
  }
  function wake(available?:string){
    if(available!==undefined&&BigInt(available)!==balance){balance=BigInt(available);revision++;}
    if(closed||active||balance===undefined||!pending.size)return;
    clearTimeout(retry);
    const amount=balance,version=revision,now=Date.now();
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
        if(result==="wait"){sale.checked=version;return;}
        pending.delete(id);
        finished.add(id);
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
  // Renewals can replace short-lived coins without changing the balance.
  return {observe,wake,coinsChanged(){revision++;},close(){closed=true;clearTimeout(retry);pending.clear();}};
}
