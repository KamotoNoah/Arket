import {Dialog,Button,Notice} from "../ui/controls";
import type {Trade} from "../protocol";
import {details,requiredRulingExecutor,type RulingApprovers} from "./model";
import type {Allocation} from "./terms";
import {TradeSigningReview} from "./SigningReview";
import {DisputeAllocation} from "./DisputeAllocation";

export function RulingReview({trade,allocation,approvers,open,busy=false,stale=false,saved=false,error,onBack,onConfirm}:{trade?:Trade;allocation?:Allocation;approvers?:RulingApprovers;open:boolean;busy?:boolean;stale?:boolean;saved?:boolean;error?:string;onBack:()=>void;onConfirm:()=>void}){
 const requiredExecutor=trade&&requiredRulingExecutor(trade);
 const eligible=requiredExecutor??approvers;
 return <Dialog focusSelector="[data-ruling-back]" open={open} title={saved?"Review saved ruling":"Confirm ruling"} onClose={()=>{if(!busy)onBack();}}
  description="This signs the decision. A permitted trader must approve it; payment completes after observed Ark settlement."
  footer={<div className="action-row"><Button data-ruling-back disabled={busy} onClick={onBack}>Back</Button><Button variant="primary" disabled={busy||stale} onClick={onConfirm}>{busy?"Saving ruling…":"Confirm ruling"}</Button></div>}>
  {trade&&allocation&&<>
   <dl className="value-list"><div><dt>Trade ID</dt><dd>{trade.id}</dd></div><div><dt>Total locked</dt><dd>{details(trade).locks.reduce((sum,lock)=>sum+BigInt(lock.value),0n).toLocaleString()} sats</dd></div><div><dt>Who may approve</dt><dd>{eligible==="either"?"Either trader":eligible==="buyer"?"Buyer":"Seller"}</dd></div></dl>
   <TradeSigningReview trade={trade} action="ruling" actor={details(trade).arbiter} allocation={allocation} approvers={eligible} saved={saved}/>
   <DisputeAllocation trade={trade} allocation={allocation}/>
   {eligible==="either"&&<p className="caption">The first accepted trader approval selects the settlement. Both traders do not need to sign.</p>}
   {stale&&<Notice tone="caution">The case or platform session changed. Go back and review the current terms.</Notice>}
   {error&&<Notice tone="danger">{error}</Notice>}
  </>}
 </Dialog>;
}
