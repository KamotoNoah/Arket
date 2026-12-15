import {HelpTip} from "../ui/controls";
import {Banknote,Landmark} from "lucide-react";
import {paymentMethod,paymentMethodAsset,premiumPercent} from "./catalog";

export const premiumExplanation = "A +2% premium puts the Bitcoin price 2% above the market rate. A −2% premium puts it 2% below.";

export function MethodAsset({id}:{id:string}) {
 const method=paymentMethod(id);
 if(!method?.asset)return id==="cash"?<Banknote aria-hidden="true"/>:<Landmark aria-hidden="true"/>;
 return <img className="method-asset" src={paymentMethodAsset(method)} alt=""/>;
}

export function PaymentTerms({method,methods,premiumBps=0,explain=false,windowLabel}:{windowLabel?:string;explain?:boolean;method:string;methods?:string[];premiumBps?:number}) {
 return <div className="trade-payment-terms">
  <span className="trade-payment-method">
   {methods||method ? (methods??[method]).map(id=>(
    <span className="payment-method-label" key={id}><MethodAsset id={id}/><strong>{paymentMethod(id)?.name}</strong></span>
   )) : "Choose a payment method"}
   {windowLabel && <span className="method-window">{windowLabel} window</span>}
  </span>
  <span className="help-label">Premium <strong>{premiumPercent(premiumBps)}</strong>
    {explain && <HelpTip label="offer premium">{premiumExplanation} The price includes the premium. The platform fee is separate.</HelpTip>}
  </span>
 </div>;
}

export function MethodChoices({methods,selected,onSelect,disabled,timing,receiving=false}:{receiving?:boolean;timing?:(id:string)=>string;methods:string[];selected:string;onSelect:(id:string)=>void;disabled?:boolean}){
 return <fieldset className="method-choices"><legend>{receiving ? "Receive payment via" : "Pay with"}</legend>{methods.map(id=><label key={id}><input type="radio" name="accepted-method" value={id} checked={id===selected} disabled={disabled} onChange={()=>onSelect(id)}/><MethodAsset id={id}/>{paymentMethod(id)?.name}{timing && <small>{timing(id)}</small>}</label>)}</fieldset>;
}
