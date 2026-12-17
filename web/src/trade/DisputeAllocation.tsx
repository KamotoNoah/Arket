import type {Trade} from "../protocol";
import {sats} from "../protocol";
import {Field,Notice} from "../ui/controls";
import {allocateContribution,allocateContributions,contributionAmount,contributionLabel,contributionRoles,percentBps,percentText,type Allocation,type ContributionRole} from "./terms";

const recipients=["buyer","seller","arbiter"] as const;
type Recipient=typeof recipients[number];
export type AllocationDraft=Record<ContributionRole,Record<Recipient,string>>;
export const allocationDraft=(allocation:Allocation):AllocationDraft=>Object.fromEntries(allocation.map(row=>[row.role,{buyer:percentText(row.buyerBps),seller:percentText(row.sellerBps),arbiter:percentText(row.arbiterBps)}])) as AllocationDraft;
export const allocationFromDraft=(draft:AllocationDraft):Allocation=>contributionRoles.map(role=>({role,buyerBps:percentBps(draft[role].buyer),sellerBps:percentBps(draft[role].seller),arbiterBps:percentBps(draft[role].arbiter)}));

// The same contribution rows and exact rounding appear in editing, confirmation
// and the signed receipt. These are read projections, never payout authority.
export function DisputeAllocation({trade,allocation,draft,onChange,disabled=false}:{trade:Trade;allocation?:Allocation;draft?:AllocationDraft;onChange?:(value:AllocationDraft)=>void;disabled?:boolean}){
 const buyerBond=trade.maker_role==="buyer"?"maker_bond":"taker_bond";
 let totals:ReturnType<typeof allocateContributions>|undefined,totalError="";
 try{totals=allocateContributions(trade,allocation??allocationFromDraft(draft!));}catch(error){totalError=(error as Error).message;}
 return <div className="dispute-allocation" data-readonly={!onChange}>
  {(["principal",buyerBond,buyerBond==="maker_bond"?"taker_bond":"maker_bond"] as const).map(role=>{
   const amount=contributionAmount(trade,role),saved=allocation?.find(row=>row.role===role),value=draft?.[role];
   let amounts:ReturnType<typeof allocateContribution>|undefined,error="";
   try{amounts=allocateContribution(amount,saved??{buyerBps:percentBps(value!.buyer),sellerBps:percentBps(value!.seller),arbiterBps:percentBps(value!.arbiter)});}catch(reason){error=(reason as Error).message;}
   return <fieldset className="allocation-row" data-contribution={role} key={role}>
    <legend>{contributionLabel(role,trade.maker_role)} <strong>{sats(String(amount))} sats</strong></legend>
    <div className="allocation-fields">{recipients.map(recipient=><div key={recipient}>
     {value&&onChange?<Field label={`${recipient==="arbiter"?"Platform":recipient==="buyer"?"Buyer":"Seller"} (%)`}><input inputMode="decimal" value={value[recipient]} disabled={disabled} onChange={event=>onChange({...draft!,[role]:{...value,[recipient]:event.target.value}})}/></Field>:<span className="caption">{recipient==="arbiter"?"Platform":recipient==="buyer"?"Buyer":"Seller"} · {saved?percentText(saved[`${recipient}Bps`])+"%":"—"}</span>}
     <span className="allocation-sats">{amounts?sats(String(amounts[recipient])):"—"} sats</span>
    </div>)}</div>
    {error&&<p className="caption" role="status">{error}</p>}
   </fieldset>;
  })}
  <DisputePayouts totals={totals}/>
  {totalError&&<Notice tone="caution">{totalError}</Notice>}
 </div>;
}
export function DisputePayouts({totals,settledFor}:{totals?:Pick<ReturnType<typeof allocateContributions>,"buyer"|"seller"|"arbiter">;settledFor?:Trade["maker_role"]}){
 const first=settledFor??"buyer",second=first==="buyer"?"seller":"buyer";
 return <dl className="value-list" aria-label="Combined dispute payouts">
   <div><dt>{settledFor?"You received":"Buyer receives"}</dt><dd>{totals?sats(String(totals[first])):"—"} sats</dd></div>
   <div><dt>{settledFor?second==="buyer"?"Buyer received":"Seller received":"Seller receives"}</dt><dd>{totals?sats(String(totals[second])):"—"} sats</dd></div>
   <div><dt>Platform dispute fee</dt><dd>{totals?sats(String(totals.arbiter)):"—"} sats</dd></div>
  </dl>;
}
