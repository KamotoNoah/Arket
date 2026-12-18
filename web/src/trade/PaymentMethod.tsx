import type {CSSProperties,SelectHTMLAttributes} from "react";
import {paymentMethodsForCurrency} from "./payment-order";
import {HelpTip} from "../ui/controls";
import {Banknote,Landmark} from "lucide-react";
import {paymentMethod,paymentMethodLabel,paymentMethodAsset,premiumPercent} from "./catalog";

export const premiumExplanation = "A +2% premium puts the Bitcoin price 2% above the market rate. A −2% premium puts it 2% below.";

// Native lazy loading can fetch the entire list in a short scroll menu.
// Keep the sized images in place for keyboard navigation and filtering.
let artwork:IntersectionObserver|undefined;
function observeOption(image:HTMLImageElement|null){
 if(!image)return;
 const observer=artwork??=new IntersectionObserver((entries,observer)=>{
  for(const {target,isIntersecting} of entries){
   if(!isIntersecting||!target.isConnected)continue;
   observer.unobserve(target);
   const img=target as HTMLImageElement;
   img.src=img.dataset.src!;
  }
 });
 observer.observe(image);
 return ()=>observer.unobserve(image);
}

export function PaymentImage({className,src,option}:{className:string;src:string;option?:boolean}){
 return option&&typeof IntersectionObserver!=="undefined"
  ?<img className={className} key={src} ref={observeOption} data-src={src} alt=""/>
  :<img className={className} src={src} alt=""/>;
}

export function MethodAsset({id,option}:{id:string;option?:boolean}) {
 const method=paymentMethod(id);
 const src=method&&paymentMethodAsset(method);
 if(!src)return id==="cash"?<Banknote className="method-asset" aria-hidden="true"/>:<Landmark className="method-asset" aria-hidden="true"/>;
 return <PaymentImage className="method-asset" src={src} option={option}/>;
}

// Keep a native single-select for filters. Browsers with a customizable
// picker can draw each option's icon too.
type FilterProps=SelectHTMLAttributes<HTMLSelectElement>&{currency:string;value:string;empty:string};
export function PaymentMethodFilter({currency,value,empty,...props}:FilterProps){
 return <span className="method-filter-control">
  {paymentMethod(value)&&<MethodAsset id={value}/>}
  <select {...props} value={value}>
   <option value="">{empty}</option>
   {paymentMethodsForCurrency(currency).map(method=>
    <option key={method.id} value={method.id} style={{"--method-art":`url("${paymentMethodAsset(method)}")`} as CSSProperties}>
     {method.name}
    </option>
   )}
  </select>
 </span>;
}

export function PaymentTerms({method,methods,premiumBps=0,explain=false,windowLabel}:{windowLabel?:string;explain?:boolean;method:string;methods?:string[];premiumBps?:number}) {
 return <div className="trade-payment-terms">
  <span className="trade-payment-method">
   {methods||method ? (methods??[method]).map(id=>(
    <span className="payment-method-label" key={id}><MethodAsset id={id}/><strong>{paymentMethodLabel(id)}</strong></span>
   )) : "Choose a payment method"}
   {windowLabel && <span className="method-window">{windowLabel} window</span>}
  </span>
  <span className="help-label">Premium <strong>{premiumPercent(premiumBps)}</strong>
    {explain && <HelpTip label="offer premium">{premiumExplanation} The price includes the premium. The platform fee is separate.</HelpTip>}
  </span>
 </div>;
}

export function MethodChoices({methods,selected,onSelect,disabled,timing,receiving=false}:{receiving?:boolean;timing?:(id:string)=>string;methods:string[];selected:string;onSelect:(id:string)=>void;disabled?:boolean}){
 return <fieldset className="method-choices"><legend>{receiving ? "Receive payment via" : "Pay with"}</legend>{methods.map(id=><label key={id}><input type="radio" name="accepted-method" value={id} checked={id===selected} disabled={disabled} onChange={()=>onSelect(id)}/><MethodAsset id={id}/>{paymentMethodLabel(id)}{timing && <small>{timing(id)}</small>}</label>)}</fieldset>;
}
