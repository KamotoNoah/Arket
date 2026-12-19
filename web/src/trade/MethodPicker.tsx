import {useEffect,useId,useRef,useState,type KeyboardEvent} from "react";
import {Check,ChevronDown,Search} from "lucide-react";
import {Button,Field} from "../ui/controls";
import {feedbackCue} from "../ui/feedback";
import {paymentMethod,paymentMethodLabel} from "./catalog";
import {allowed,type OfferTimingPolicy} from "./offer-limits";
import {CUSTOM_NAME_LIMIT,customPaymentID,customPaymentName} from "./payment-id";
import {paymentMethodsForCurrency} from "./payment-order";
import {methodAvailable} from "./payment-timing";
import {MethodAsset} from "./PaymentMethod";

type Props = {
  value: string[];
  currency: string;
  policy: OfferTimingPolicy;
  onChange: (next:string[]) => void;
};

export function MethodPicker({value,currency,policy,onChange}:Props) {
  const [mode,setMode]=useState<"closed"|"list"|"custom">("closed");
  const [query,setQuery]=useState("");
  const [name,setName]=useState("");
  const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null);
  const input=useRef<HTMLInputElement>(null),listID=useId();
  const open=mode!=="closed";
  const {offerLimits:limits,swiftProfiles,paymentWindows}=policy;
  const enabled=new Set(paymentWindows.map(rule=>rule.method));
  const available=(id:string)=>enabled.has(id)&&allowed(limits.methods,id)&&methodAvailable(id,currency,swiftProfiles);
  const customAllowed=available("custom");
  const full=value.length>=limits.maxMethods;
  const q=query.trim().toLowerCase();
  const named=value.filter(id=>customPaymentName(id)).map(id=>paymentMethod(id)!);
  const catalog=paymentMethodsForCurrency(currency).filter(item=>item.id!=="custom"&&available(item.id));
  const filtered=[...named,...catalog].filter(item=>!q||item.name.toLowerCase().includes(q)||item.id.includes(q));

  useEffect(()=>{
    if(!open)return;
    // Dismiss on click, so the layout stays put until the pointer is released.
    const outside=(event:MouseEvent)=>{
      if(root.current&&!event.composedPath().includes(root.current)){setMode("closed");setQuery("");}
    };
    document.addEventListener("click",outside);
    return ()=>document.removeEventListener("click",outside);
  },[open]);
  useEffect(()=>{
    if(!open)return;
    const frame=requestAnimationFrame(()=>input.current?.focus());
    return ()=>cancelAnimationFrame(frame);
  },[mode,open]);

  function close(){
    setMode("closed");setQuery("");trigger.current?.focus({preventScroll:true});
  }
  function toggle(id:string){
    const active=value.includes(id);
    if(!active&&full)return;
    onChange(active?value.filter(method=>method!==id):[...value,id]);
    close();feedbackCue("selection");
  }
  function startCustom(){
    setName(q==="custom"?"":query.trim());
    setMode("custom");
  }
  const trimmed=name.trim(),customID=customPaymentID(trimmed);
  const length=Array.from(trimmed).length;
  const error=length>CUSTOM_NAME_LIMIT?`Use up to ${CUSTOM_NAME_LIMIT} characters.`
    :trimmed&&!customID?"Use a visible name without vertical bars or control characters."
    :customID&&value.some(id=>id.toLowerCase()===customID.toLowerCase())?"This method is already selected.":"";
  function addCustom(){
    if(customID&&!error&&customAllowed&&!full)toggle(customID);
  }
  function keyDown(event:KeyboardEvent<HTMLDivElement>){
    if(event.nativeEvent.isComposing)return;
    if(event.key==="Escape"&&open){
      event.preventDefault();event.stopPropagation();
      if(mode==="custom")setMode("list");else close();
      return;
    }
    if(event.key==="Enter"&&event.target===input.current){
      event.preventDefault();
      if(mode==="custom")addCustom();
      else if(!filtered.length&&customAllowed&&!full)startCustom();
      else if(filtered.length===1)toggle(filtered[0].id);
      return;
    }
    if(mode==="custom"||(event.key!=="ArrowDown"&&event.key!=="ArrowUp"))return;
    event.preventDefault();
    if(!open){setMode("list");return;}
    const items=Array.from(root.current?.querySelectorAll<HTMLButtonElement>(".method-option:enabled")??[]);
    if(!items.length)return;
    const current=items.indexOf(document.activeElement as HTMLButtonElement);
    const next=current<0?(event.key==="ArrowDown"?0:items.length-1):(current+(event.key==="ArrowDown"?1:-1)+items.length)%items.length;
    items[next].focus();
  }

  return <div className={`method-select${open?" method-select-open":""}`} onKeyDown={keyDown} ref={root}>
    <button type="button" className="method-trigger" ref={trigger} aria-haspopup="listbox" aria-expanded={open}
      aria-controls={mode==="list"?listID:undefined} aria-label="Payment methods" onClick={()=>open?close():setMode("list")}>
      <span className="method-trigger-assets" aria-hidden="true">{value.slice(0,2).map(id=><MethodAsset key={id} id={id}/>)}</span>
      <span className="method-trigger-text">
        <strong>{value.map(paymentMethodLabel).join(", ")||"Select payment methods"}</strong>
        <small>{value.length?`${value.length} of ${limits.maxMethods} selected`:limits.maxMethods===1?"Choose one":`Choose up to ${limits.maxMethods}`}</small>
      </span>
      <ChevronDown className="method-chev" aria-hidden="true"/>
    </button>
    {mode==="list"&&<div className="method-menu">
      <div className="method-search">
        <Search aria-hidden="true"/>
        <input ref={input} type="text" value={query} placeholder="Search methods…" aria-label="Search payment methods"
          onChange={event=>setQuery(event.target.value)}/>
        {query&&<Button variant="quiet" className="method-clear" aria-label="Clear payment method search" onClick={()=>setQuery("")}>Clear</Button>}
      </div>
      {customAllowed&&<button type="button" className="method-add-custom" disabled={full} onClick={startCustom}>
        <MethodAsset id="custom"/>Add custom method
      </button>}
      <ul className="method-options" role="listbox" id={listID} aria-label="Payment methods" aria-multiselectable="true">
        {filtered.map(item=>{
          const active=value.includes(item.id);
          return <li key={item.id}>
            <button type="button" role="option" aria-selected={active} disabled={!active&&full}
              className={active?"method-option is-active":"method-option"} onClick={()=>toggle(item.id)}>
              <MethodAsset id={item.id} option/><span className="method-name">{item.name}</span>
              {active&&<Check className="method-check" aria-hidden="true"/>}
            </button>
          </li>;
        })}
        {!filtered.length&&<li className="method-empty">No payment method matches “{query}”.</li>}
      </ul>
    </div>}
    {mode==="custom"&&<div className="method-menu method-custom-editor">
      <Field label="Custom payment method" hint="This name is public. Keep payment details in the private trade chat.">
        <input ref={input} value={name} placeholder="Payment method name" autoComplete="off" aria-invalid={!!error}
          onChange={event=>setName(event.target.value)}/>
      </Field>
      {error&&<p className="caption" role="alert">{error}</p>}
      <div className="method-custom-actions">
        <small>{length} / {CUSTOM_NAME_LIMIT}</small>
        <Button variant="quiet" onClick={()=>setMode("list")}>Cancel</Button>
        <Button variant="primary" disabled={!customID||!!error||full||!customAllowed} onClick={addCustom}>Add method</Button>
      </div>
    </div>}
  </div>;
}
