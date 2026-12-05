import {useEffect,useLayoutEffect,useMemo,useRef,useState,useId,type KeyboardEvent} from "react";
import {ESCROW_RESERVE,coverageWindow,methodAvailable,paymentWindowLabel,type SWIFTProfile} from "./payment-timing";
import {fetchWindowPolicies,type OfferTimingPolicy} from "./client";
import {formatWindow} from "../ui/time";
import {ArrowDownLeft, ArrowUpRight, ArrowLeft, ArrowRight, Check, Coins, ChevronDown, Pencil, Search} from "lucide-react";
import {Button,Dialog,Field,HelpTip,Notice} from "../ui/controls";
import {Persona,freshPersonaAppearance} from "../ui/Persona";
import {feedbackCue} from "../ui/feedback";
import {fiat,sats} from "../protocol";
import {depositSats,MIN_PRINCIPAL} from "./terms";
import {DEFAULT_FUNDING_WINDOW,FUNDING_WINDOW_STEP,MAX_FUNDING_WINDOW,MIN_FUNDING_WINDOW,MIN_WINDOW} from "./terms";
import {currencies,currencyInfo,currencyName,currencyMinor,paymentMethods,paymentMethod,satsForFiat,parsePremium,premiumLabel,premiumPercent,adjustedRate,CONTRACT_DESCRIPTION_LIMIT,validContractDescription,type ExchangeRate,type OfferTerms} from "./catalog";
import {fetchRate} from "./client";
import {MethodAsset} from "./PaymentMethod";

import {OfferPresets} from "./OfferPresets";
import type {OfferPreset} from "./presets";

export function CurrencyAsset({code}:{code:string}) {
 const flag=currencyInfo(code)?.flag;
 return flag?<img className="currency-asset" src={`/assets/currencies/${flag}.svg`} alt=""/>:<Coins className="currency-asset" aria-hidden="true"/>;
}
const timerHelp="The clock starts when the Bitcoin and both deposits are secured. It covers payment and confirmation. When time runs out, funds stay locked; you can still report or confirm payment.";
const fundingHelp="Starts at the verified match and sets the time to secure the remaining Bitcoin. The chat timer starts separately.";
function DurationPicker({label,help,min,max,step,value,onChange,presets}:{label:string;help:string;min:number;max:number;step:number;value:number;onChange:(n:number)=>void;presets:number[]}){
 const duration=formatWindow(value);
 return <fieldset className="duration-picker">
   <legend>{label}</legend>
   <div className="duration-track">
     <input type="range" aria-label={label} min={min} max={max} step={step} value={value} aria-valuetext={duration} onChange={event=>onChange(Number(event.target.value))}/>
     <div className="duration-value">
       <Button variant="quiet" aria-label={`Shorter ${label.toLowerCase()}`} disabled={value<=min} onClick={()=>onChange(Math.max(min,value-step))}>−</Button>
       <output>{duration}</output>
       <Button variant="quiet" aria-label={`Longer ${label.toLowerCase()}`} disabled={value>=max} onClick={()=>onChange(Math.min(max,value+step))}>+</Button>
     </div>
     <HelpTip label={label.toLowerCase()}>{help}</HelpTip>
   </div>
   <div className="duration-presets">{[...new Set([min,...presets,max])].filter(n=>n>=min&&n<=max).map(n=><Button key={n} variant="quiet" aria-pressed={n===value} onClick={()=>onChange(n)}>{formatWindow(n)}</Button>)}</div>
 </fieldset>;
}

function CurrencyPicker({value,onChange}:{value:string;onChange:(code:string)=>void}) {
 const [open,setOpen]=useState(false);
 const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),listID=useId();
 useEffect(()=>{
   if(!open)return;
   const close=(event:MouseEvent)=>{if(!root.current?.contains(event.target as Node))setOpen(false);};
   document.addEventListener("click",close);
   return()=>document.removeEventListener("click",close);
 },[open]);
 useLayoutEffect(()=>{if(open)root.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({preventScroll:true});},[open]);
 function close(){setOpen(false);trigger.current?.focus({preventScroll:true});}
 function navigate(event:KeyboardEvent<HTMLDivElement>){
   if(event.key==="Escape"&&open){event.preventDefault();event.stopPropagation();close();return;}
   if(event.key!=="ArrowDown"&&event.key!=="ArrowUp")return;
   event.preventDefault();
   if(!open){setOpen(true);return;}
   const options=Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')??[]);
   const index=options.indexOf(document.activeElement as HTMLButtonElement);
   options[(index+(event.key==="ArrowDown"?1:-1)+options.length)%options.length]?.focus();
 }
 return <div className="currency-picker" ref={root} onKeyDown={navigate}>
   <span id={`${listID}-label`}>Currency</span>
   <button type="button" className="currency-trigger" ref={trigger} aria-labelledby={`${listID}-label ${listID}-value`} aria-haspopup="listbox"
     aria-expanded={open} aria-controls={listID} onClick={()=>open?close():setOpen(true)}>
     <CurrencyAsset code={value}/><span id={`${listID}-value`}>{value}</span><ChevronDown aria-hidden="true"/>
   </button>
   {open&&<div className="currency-options" id={listID} role="listbox" aria-label="Currencies">
     {currencies.map(({code})=><button type="button" key={code} role="option" aria-selected={value===code}
       onClick={()=>{if(code!==value)onChange(code);close();}}>
       <CurrencyAsset code={code}/><strong>{code}</strong><span>{currencyName(code)}</span>
     </button>)}
   </div>}
 </div>;
}
function MethodPicker({value,onChange,currency,swiftProfiles}:{value:string[];currency:string;swiftProfiles?:SWIFTProfile[];onChange:(next:string[])=>void}) {
 const [open,setOpen]=useState(false),[query,setQuery]=useState("");
 const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),searchBox=useRef<HTMLInputElement>(null),listID=useId();
 const filtered=useMemo(()=>{const q=query.trim().toLowerCase();return paymentMethods.filter(item=>(!q||item.name.toLowerCase().includes(q)||item.id.includes(q))&&methodAvailable(item.id,currency,swiftProfiles));},[query,currency,swiftProfiles]);
 useEffect(()=>{
   if(!open)return;
   // Close on the completed click. Closing while the pointer is still down
   // reshapes the dialog under the trader's hand and swallows that same click.
   const close=(event:MouseEvent)=>{if(!root.current?.contains(event.target as Node))setOpen(false);};
   document.addEventListener("click",close);
   return()=>document.removeEventListener("click",close);
 },[open]);
 useEffect(()=>{if(open){requestAnimationFrame(()=>searchBox.current?.focus());}},[open]);
 const selected=value.map(id=>paymentMethod(id)?.name).join(", ");
 function close(){setOpen(false);setQuery("");trigger.current?.focus({preventScroll:true});}
 function keyDown(event:KeyboardEvent<HTMLDivElement>){
   if(event.key==="Escape"&&open){event.preventDefault();event.stopPropagation();close();return;}
   if(event.key!=="ArrowDown"&&event.key!=="ArrowUp")return;
   event.preventDefault();
   if(!open){setOpen(true);return;}
   const items=root.current?.querySelectorAll<HTMLButtonElement>(".method-option")??[];
   if(!items.length)return;
   const current=Array.from(items).indexOf(document.activeElement as HTMLButtonElement);
   const next=current<0?(event.key==="ArrowDown"?0:items.length-1):(current+(event.key==="ArrowDown"?1:-1)+items.length)%items.length;
   items[next]?.focus();
 }
 return <div className={`method-select${open?" method-select-open":""}`} onKeyDown={keyDown} ref={root}>
   <button type="button" className="method-trigger" ref={trigger} aria-haspopup="listbox" aria-expanded={open} aria-controls={listID} aria-label="Payment methods" onClick={()=>open?close():setOpen(true)}>
     <span className="method-trigger-assets" aria-hidden="true">{value.slice(0,2).map(id=><MethodAsset key={id} id={id}/>)}</span>
     <span className="method-trigger-text"><strong>{selected||"Select payment methods"}</strong><small>{value.length?`${value.length} of 8 selected`:"Choose one to eight"}</small></span>
     <ChevronDown className="method-chev" aria-hidden="true"/>
   </button>
   {open&&<div className="method-menu">
     <div className="method-search"><Search aria-hidden="true"/><input ref={searchBox} type="text" value={query} placeholder="Search methods…" aria-label="Search payment methods"
       onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{
         if(event.key==="ArrowDown"){event.preventDefault();root.current?.querySelector<HTMLButtonElement>(".method-option")?.focus();}
       }}/>{query&&<Button variant="quiet" className="method-clear" aria-label="Clear payment method search" onClick={()=>setQuery("")}>Clear</Button>}</div>
     <ul className="method-options" role="listbox" id={listID} aria-label="Payment methods" aria-multiselectable="true">
       {filtered.map(item=>{const active=value.includes(item.id);return <li key={item.id}>
         <button type="button" role="option" aria-selected={active} disabled={!active&&value.length>=8} className={active?"method-option is-active":"method-option"}
           onClick={()=>{onChange(active?value.filter(id=>id!==item.id):[...value,item.id]);close();feedbackCue("selection");}}>
           <MethodAsset id={item.id}/><span className="method-name">{item.name}</span>{active&&<Check className="method-check" aria-hidden="true"/>}
         </button>
       </li>})}
       {!filtered.length&&<li className="method-empty">No payment method matches “{query}”.</li>}
     </ul>
   </div>}
 </div>;
}
const SIDE=0,PAYMENT=1,TIMERS=2,REVIEW=3,PERSONA=4;
const steps=["Side","Payment","Timers","Review","Persona"];
export function OfferWizard({open,onClose,account,onCreate,onPrepare,creating,error,presetStore,depositExpiry}:{depositExpiry?:(deposit:number)=>Promise<number|undefined>;open:boolean;onClose:()=>void;account?:string;onCreate:(terms:OfferTerms)=>Promise<void>;onPrepare?:()=>Promise<void>;creating:boolean;error:string;presetStore?:(values?:OfferPreset[])=>Promise<OfferPreset[]>}) {
 const formID=useId();
 const [step,setStep]=useState(SIDE),[reviewEdit,setReviewEdit]=useState(false),[role,setRole]=useState<"buyer"|"seller">("buyer"),[appearance,setAppearance]=useState(freshPersonaAppearance);
 useEffect(()=>{if(open&&step>=REVIEW)void onPrepare?.().catch(()=>{});},[open,step>=REVIEW,account,onPrepare]);
 const [currency,setCurrency]=useState("USD"),[methods,setMethods]=useState<string[]>([]),[range,setRange]=useState(false),[minimum,setMinimum]=useState(""),[maximum,setMaximum]=useState("");
 const [description,setDescription]=useState("");
 const descriptionInput=useRef<HTMLTextAreaElement>(null),editDescription=useRef(false);
 const contractDescription=description.replace(/^[ \t\n]+|[ \t\n]+$/g,"");
 const descriptionLength=Array.from(contractDescription).length;
 const descriptionValid=validContractDescription(contractDescription);
 const [premium,setPremium]=useState("0");
 const [publicDuration,setPublicDuration]=useState(86400);
 const [fundingWindow,setFundingWindow]=useState(DEFAULT_FUNDING_WINDOW);
 const [instantWindow,setInstantWindow]=useState(86400);
 const [window,setWindow]=useState<number|undefined>(undefined);
 const [methodOptions,setMethodOptions]=useState<OfferTimingPolicy>();
 const [policyError,setPolicyError]=useState(false),[policyRetry,setPolicyRetry]=useState(0);
 useEffect(()=>{
   if(!open)return;
   let live=true;
   setPolicyError(false);
   fetchWindowPolicies().then(policy=>{if(live)setMethodOptions(policy);}).catch(()=>{if(live)setPolicyError(true);});
   return()=>{live=false;};
 },[open,policyRetry]);
 // Reset the window when the method changes; the picker resolves to the new default.
 const methodKey=methods.join(","),previousMethod=useRef(methodKey);
 useEffect(()=>{if(previousMethod.current!==methodKey){previousMethod.current=methodKey;setWindow(undefined);}},[methodKey]);
 const options=methods.map(id=>methodOptions?.paymentWindows.find(option=>option.class===paymentMethod(id)?.class));
 const swift=methods.includes("swift")?methodOptions?.swiftProfiles?.find(profile=>profile.currency===currency):undefined;
 const fixedOptions=options.filter((_,i)=>!["sepa","swift","sepa-instant"].includes(methods[i]));
 const windowPolicy=options.length&&options.every(Boolean)?{
   ceil:fixedOptions.length?Math.min(...fixedOptions.map(p=>p!.ceil)):MIN_WINDOW,
   default:fixedOptions.length?Math.min(Math.min(...fixedOptions.map(p=>p!.ceil)),Math.max(...fixedOptions.map(p=>p!.default))):MIN_WINDOW
 }:undefined;
 const [rate,setRate]=useState<ExchangeRate>(),[rateError,setRateError]=useState(""),[loading,setLoading]=useState(false),[refresh,setRefresh]=useState(0),[validation,setValidation]=useState("");
 const rateRefresh=useRef(-1);
 const heading=useRef<HTMLHeadingElement>(null),moved=useRef(false);
 useLayoutEffect(()=>{if(moved.current){
   const target=editDescription.current?descriptionInput.current:heading.current;
   target?.focus({preventScroll:true});target?.scrollIntoView({block:"nearest",behavior:"instant"});
   moved.current=false;editDescription.current=false;
 }},[step]);
 useEffect(()=>{
   if(!open||step<PAYMENT||step>=REVIEW)return;
   if(rate?.currency===currency&&Date.now()-Date.parse(rate.as_of)<=15*60000&&Date.parse(rate.as_of)<=Date.now()+120000&&refresh===rateRefresh.current)return;
   const abort=new AbortController();setLoading(true);setRateError("");
   fetchRate(currency,abort.signal).then(value=>{if(abort.signal.aborted)return;setRate(value);rateRefresh.current=refresh;}).catch(e=>{if(!abort.signal.aborted)setRateError(e.message);}).finally(()=>{if(!abort.signal.aborted)setLoading(false);});
   return ()=>abort.abort();
 // Moving between payment and timers preserves one observation; Review freezes it.
 },[open,currency,refresh,step>=PAYMENT&&step<REVIEW]);
 let terms:OfferTerms|undefined,amountError="",premiumBps=0;
 try { premiumBps=parsePremium(premium);
   if(premiumBps < -1000 || premiumBps > 5000)throw new Error("Enter a premium from −10% to 50%.");
   if(!methods.length)throw new Error("Choose at least one payment method.");
   if(!rate||rate.currency!==currency)throw new Error("Choose a currency and load its live rate.");
   if(!minimum.trim())throw new Error(range?"Enter the minimum amount.":"Enter an amount.");
   if(range&&!maximum.trim())throw new Error("Enter the maximum amount.");
   const min=currencyMinor(minimum,currency),max=currencyMinor(range?maximum:minimum,currency);
   if(BigInt(min)>BigInt(max))throw new Error("The minimum must not exceed the maximum.");
   const minSats=satsForFiat(min,rate,premiumBps),maxSats=satsForFiat(max,rate,premiumBps);
   if(BigInt(minSats)<MIN_PRINCIPAL||BigInt(maxSats)>5000000n)throw new Error("For this beta, choose an amount worth 22,000–5,000,000 sats at your offer price.");
   if(!descriptionValid)throw new Error("Enter a plain-text contract description of up to 1,000 characters.");
   terms={contractDescription:contractDescription||undefined,role,minimum:minSats,principal:maxSats,minimumFiat:min,fiat:max,currency,paymentMethod:methods[0],paymentMethods:methods,publicDuration,appearance,rate,premiumBps,
     window:window??windowPolicy?.default,fundingWindow,swift,reserve:methodOptions?.escrowReserve,instantWindow:methods.includes("sepa-instant")?instantWindow:undefined};
 } catch(e){amountError=e instanceof Error?e.message:"Check your amount.";}
 function goTo(next:number){setValidation("");moved.current=true;setStep(next);feedbackCue("selection");}
 const selectedWindow=window??windowPolicy?.default;
 const deposit=terms?Number(depositSats(BigInt(terms.principal))):undefined;
 const [expiry,setExpiry]=useState<number>();
 const reviewingTimers=open && (step===TIMERS || step===REVIEW);
 useEffect(()=>{
   let active=true;
   setExpiry(undefined);
   if(reviewingTimers && deposit && depositExpiry)
     void depositExpiry(deposit).then(result=>{if(active)setExpiry(result);}).catch(()=>{});
   return ()=>{active=false;};
 },[reviewingTimers,deposit,depositExpiry,account]);
 const coverageFor=(chat:number)=>coverageWindow(methods,chat,swift,instantWindow,methodOptions?.escrowReserve)+fundingWindow;
 const available=expiry===undefined?undefined:Math.floor((expiry-Date.now())/1000);
 const required=selectedWindow===undefined?undefined:coverageFor(selectedWindow)+publicDuration;
 const needsRenewal=available!==undefined && required!==undefined && required>available;
 const listing=needsRenewal?Math.floor((available-required+publicDuration)/60)*60:0;
 const chat=needsRenewal && fixedOptions.length?Math.floor((available-publicDuration-fundingWindow-(methodOptions?.escrowReserve??ESCROW_RESERVE))/3600)*3600:0;
 const timingNotice=needsRenewal && <p role="status">
   Your deposit currently covers {formatWindow(Math.max(0,Math.floor(available/60))*60)}. These timers need {formatWindow(required)} including dispute time. Publishing with these timers requires a free renewal.{" "}
   {listing>=600?<Button variant="quiet" onClick={()=>setPublicDuration(listing)}>List for {listing/60} minutes</Button>:
     chat>=MIN_WINDOW && selectedWindow!==undefined && chat<selectedWindow && coverageFor(chat)+publicDuration<=available?
       <Button variant="quiet" onClick={()=>setWindow(chat)}>Use a {formatWindow(chat)} chat</Button>:null}
 </p>;
 const windowValid=selectedWindow!==undefined&&Number.isInteger(selectedWindow/3600)&&selectedWindow>=MIN_WINDOW&&selectedWindow<=(windowPolicy?.ceil??0);
 function edit(next:number){setReviewEdit(true);goTo(next);}
 function next(){
   if(step===PAYMENT&&!terms){setValidation(amountError);return;}
   if(step>=TIMERS&&!windowValid){setValidation("Choose a chat timer within the available hours.");return;}
   if(reviewEdit&&terms&&windowValid){setReviewEdit(false);goTo(REVIEW);}
   else goTo(step+1);
 }
 function applyPreset(value:OfferPreset){
   const premiumValue=value.premiumBps/100;
   if(premiumValue<-10||premiumValue>50)throw new Error("This template's premium is outside the available range. Choose current terms.");
   if(value.methods.some(id=>!methodAvailable(id,value.currency,methodOptions?.swiftProfiles)))
     throw new Error("This template includes a payment method unavailable for its currency.");
   const policies=value.methods.filter(id=>!["sepa","sepa-instant","swift"].includes(id))
     .map(id=>methodOptions?.paymentWindows.find(option=>option.class===paymentMethod(id)?.class));
   if(policies.some(p=>!p||value.window>p.ceil))throw new Error("This template's chat timer is no longer available. Choose current terms.");
   previousMethod.current=value.methods.join(",");
   setRole(value.role);setCurrency(value.currency);setMethods(value.methods);setPublicDuration(value.publicDuration);
   setRange(value.range);setMinimum(value.minimum);setMaximum(value.maximum);setPremium(String(premiumValue));setWindow(value.window);setInstantWindow(value.instantWindow??86400);
   setFundingWindow(value.fundingWindow??DEFAULT_FUNDING_WINDOW);
   setDescription("");
   if(rate?.currency!==value.currency)setRate(undefined);
   setAppearance(freshPersonaAppearance());setReviewEdit(false);goTo(SIDE);
 }
 const presetDraft=step===REVIEW&&terms&&windowValid&&selectedWindow!==undefined
   ?{role,currency,methods,publicDuration,range,minimum,maximum,premiumBps,window:selectedWindow,fundingWindow,instantWindow:methods.includes("sepa-instant")?instantWindow:undefined}
   :undefined;
 const side=role==="buyer"?"Buy":"Sell";
 return (
  <Dialog
    open={open}
    onClose={onClose}
    title="Create an offer"
    description={
      step>=REVIEW&&terms
        ? `Next, review your ${sats(String(depositSats(BigInt(terms.principal))))}-sat deposit. Nothing is locked yet.`
        : "Choose your terms. Locking your deposit comes next."
    }
    footer={
      <div className="offer-wizard-actions">
        {step>SIDE&&(
          <Button disabled={creating} onClick={()=>{setReviewEdit(false);goTo(step-1);}}>
            <ArrowLeft aria-hidden="true"/>Back
          </Button>
        )}
        <Button
          variant="primary"
          type="submit"
          form={formID}
          disabled={
            creating ||
            (step===PAYMENT&&(!rate||loading||!!rateError||!methods.length)) ||
            (step>=REVIEW&&(!terms||!windowValid)) ||
            (step===TIMERS&&!windowValid)
          }
        >
          {step===PERSONA?(creating?"Preparing your offer…":"Create offer draft"):step===REVIEW?"Confirm offer terms":reviewEdit?"Review changes":"Continue"}
          {step<REVIEW&&<ArrowRight aria-hidden="true"/>}
        </Button>
      </div>
    }
  >
    <form
      id={formID}
      className="offer-wizard"
      onSubmit={event=>{
        event.preventDefault();
        if(step<PERSONA)next();
        else if(terms&&windowValid&&!creating)void onCreate(terms);
      }}
    >
      <ol className="offer-steps" aria-label="Offer steps">
        {steps.map((label,i)=>(
          <li key={label} aria-current={step===i?"step":undefined} data-complete={i<step}>
            <button
              type="button"
              disabled={creating||i>=step}
              aria-label={i<step?`Revisit ${label.toLowerCase()}`:label}
              onClick={()=>step>=REVIEW&&i<REVIEW?edit(i):goTo(i)}
            >
              <span>{i<step?<Check aria-hidden="true"/>:i+1}</span>
              <small>{label}</small>
            </button>
          </li>
        ))}
      </ol>
      <section
        key={step}
        className="offer-step"
        aria-label={["Offer side","Offer payment","Offer timer","Offer review","Offer persona"][step]}
      >
        <h3 id="offer-step-heading" ref={heading} tabIndex={-1}>
          {["What would you like to do?","Payment and amount","Set your timers","Review your offer","Your persona for this trade"][step]}
        </h3>
        {step===SIDE&&(
          <fieldset className="offer-side">
            <legend className="sr-only">Your offer</legend>
            {(["buyer","seller"] as const).map(value=>(
              <label className="choice-option" key={value}>
                <input type="radio" name="side" value={value} checked={role===value} onChange={()=>setRole(value)}/>
                {value==="buyer"?<ArrowDownLeft aria-hidden="true"/>:<ArrowUpRight aria-hidden="true"/>}
                <span>
                  <strong>{value==="buyer"?"Buy Bitcoin":"Sell Bitcoin"}</strong>
                  <small>{value==="buyer"?"Pay in your chosen currency":"Receive your chosen currency"}</small>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {step===PAYMENT&&(
          <>
            <div className="offer-amount-mode" role="group" aria-label="Amount type">
              <Button aria-pressed={!range} onClick={()=>setRange(false)}>Fixed amount</Button>
              <Button aria-pressed={range} onClick={()=>setRange(true)}>Amount range</Button>
            </div>
            <div className="offer-money-fields">
              <CurrencyPicker value={currency} onChange={code=>{
                setCurrency(code);setMethods(methods.filter(method=>methodAvailable(method,code,methodOptions?.swiftProfiles)));setMinimum("");setMaximum("");setRate(undefined);setValidation("");
              }}/>
              <Field label={`${range?"Minimum amount":"Amount"} (${currency})`}>
                <input inputMode={currencyInfo(currency)?.decimals?"decimal":"numeric"} value={minimum} onChange={event=>{setMinimum(event.target.value);setValidation("");}} autoComplete="off"/>
              </Field>
              {range&&<Field label={`Maximum amount (${currency})`}>
                <input inputMode={currencyInfo(currency)?.decimals?"decimal":"numeric"} value={maximum} onChange={event=>{setMaximum(event.target.value);setValidation("");}} autoComplete="off"/>
              </Field>}
            </div>
            <MethodPicker value={methods} currency={currency} swiftProfiles={methodOptions?.swiftProfiles} onChange={next=>{setMethods(next);setValidation("");}}/>
            <div className="offer-price-fields">
              <Field label="Premium (%)">
                <input inputMode="decimal" value={premium} onChange={event=>{setPremium(event.target.value);setValidation("");}} autoComplete="off" aria-describedby={`${formID}-premium`}/>
              </Field>
              <p className="caption" id={`${formID}-premium`}>−10% to 50%. Positive is above the market price.</p>
            </div>
            <div className="offer-rate" aria-live="polite">
              <div>
                {loading?<span className="loading-status">Getting the live rate…</span>:rateError?<span>{rateError}</span>:rate?.currency===currency&&<>
                  <strong>1 BTC = {Number(adjustedRate(rate,terms?premiumBps:0)).toLocaleString("en-US",{maximumFractionDigits:8})} {currency}</strong>
                  <small>{terms?premiumLabel(premiumBps):"Market price"} · Yadio</small>
                </>}
                {terms&&<small className="offer-estimate">≈ {sats(terms.minimum)}{terms.minimum!==terms.principal?`–${sats(terms.principal)}`:""} sats</small>}
              </div>
              <Button variant="quiet" disabled={loading} onClick={()=>setRefresh(n=>n+1)}>
                {rateError?"Try again":"Update rate"}
              </Button>
            </div>
            <Field label="Contract description (optional)"
              hint={<>Tell the taker what they need to do for this trade. These instructions are public. <span>{descriptionLength.toLocaleString("en-US")} / {CONTRACT_DESCRIPTION_LIMIT.toLocaleString("en-US")}</span></>}>
              <textarea ref={descriptionInput} rows={3} value={description}
                aria-invalid={!descriptionValid||undefined}
                onChange={event=>{setDescription(event.target.value);setValidation("");}} />
            </Field>
          </>
        )}
        {step===TIMERS&&(
          <>
            <DurationPicker label="Public timer" help="Starts when your funded offer is published. It stops new matches when it ends, including while paused. Your deposit stays locked until you close the offer and return it." min={600} max={86400} step={60} value={publicDuration} onChange={setPublicDuration} presets={[3600,10800,21600,43200]}/>
            {timingNotice}
            <DurationPicker label="Funding window" help={fundingHelp} min={MIN_FUNDING_WINDOW} max={MAX_FUNDING_WINDOW} step={FUNDING_WINDOW_STEP} value={fundingWindow} onChange={setFundingWindow} presets={[DEFAULT_FUNDING_WINDOW,10800,21600]}/>
            {methods.filter(method=>method==="sepa"||method==="swift").map(method=><p key={method}>{paymentMethod(method)?.name} chat · {paymentWindowLabel(method,"",swift)}</p>)}
            {methods.includes("sepa-instant")&&<Field label="SEPA Instant chat"><select value={instantWindow} onChange={event=>setInstantWindow(Number(event.target.value))}><option value={86400}>24 hours</option><option value={14400}>4 hours · fast trade</option></select></Field>}
            {windowPolicy&&selectedWindow!==undefined?(
              fixedOptions.length>0&&<DurationPicker label="Chat timer" help={timerHelp} min={MIN_WINDOW} max={windowPolicy.ceil} step={3600} value={selectedWindow} onChange={setWindow} presets={[21600,43200,86400]}/>
            ):policyError?(
              <Notice tone="caution">Could not load timer options. <Button onClick={()=>setPolicyRetry(n=>n+1)}>Try again</Button></Notice>
            ):(
              <p role="status">Getting timer options…</p>
            )}
          </>
        )}
        {step===REVIEW&&terms&&(
          <>
            <section className="offer-review-group" aria-labelledby={`${formID}-review-payment`}>
              <header className="offer-review-heading">
                <h4 id={`${formID}-review-payment`}>Payment</h4>
                <Button variant="quiet" className="icon-button" aria-label="Edit payment and amount" title="Edit payment and amount" onClick={()=>edit(PAYMENT)}>
                  <Pencil aria-hidden="true"/>
                </Button>
              </header>
              <div className="offer-review-amount">
                <span>{side} Bitcoin for</span>
                <strong>{fiat(terms.minimumFiat,currency)}{terms.minimumFiat!==terms.fiat?`–${fiat(terms.fiat,currency)}`:""} <small title={currencyName(currency)}><CurrencyAsset code={currency}/>{currency}</small></strong>
              </div>
              <div className="offer-review-method">
                {methods.map(id=><span className="payment-method-label" key={id}><MethodAsset id={id}/>{paymentMethod(id)?.name}</span>)}
              </div>
              <dl className="value-list offer-review-pricing">
                <div><dt>Premium</dt><dd>{premiumPercent(terms.premiumBps)}</dd></div>
                <div><dt>Platform fee</dt><dd>0.5% of the trade amount</dd></div>
              </dl>
            </section>
            {terms.contractDescription&&<section className="offer-review-group contract-description" aria-labelledby={`${formID}-review-description`}>
              <header className="offer-review-heading">
                <h4 id={`${formID}-review-description`}>Contract description</h4>
                <Button variant="quiet" className="icon-button" aria-label="Edit contract description" title="Edit contract description"
                  onClick={()=>{editDescription.current=true;edit(PAYMENT);}}>
                  <Pencil aria-hidden="true"/>
                </Button>
              </header>
              <p className="contract-description-text">{terms.contractDescription}</p>
            </section>}
            <section className="offer-review-group" aria-labelledby={`${formID}-review-timing`}>
              <header className="offer-review-heading">
                <h4 id={`${formID}-review-timing`}>Timing</h4>
                <Button variant="quiet" className="icon-button" aria-label="Edit timers" title="Edit timers" onClick={()=>edit(TIMERS)}>
                  <Pencil aria-hidden="true"/>
                </Button>
              </header>
              {timingNotice}
              <dl className="offer-review-timing">
                <div><dt>Public timer</dt><dd>{formatWindow(publicDuration)}</dd></div>
                <div><dt>Funding window <HelpTip label="funding window">{fundingHelp}</HelpTip></dt><dd>{formatWindow(fundingWindow)}</dd></div>
                {terms.window&&<div><dt>Chat window <HelpTip label="chat timer">{timerHelp}</HelpTip></dt><dd>{terms.paymentMethods.map(method=>`${paymentMethod(method)?.name??method}: ${paymentWindowLabel(method,formatWindow(terms.window!),terms.swift,terms.instantWindow)}`).join(" · ")}</dd></div>}
              </dl>
            </section>
          </>
        )}
        {step===PERSONA&&terms&&(
          <section className="offer-persona-choice" aria-label="Your name and picture for this offer">
            <Persona publicKey={account??appearance} appearance={appearance} size={96}/>
            <div className="offer-persona-copy">
              <p className="caption">Try a few names. The one you keep goes on this offer.</p>
              <Button variant="quiet" disabled={creating} onClick={()=>{setAppearance(freshPersonaAppearance());feedbackCue("selection");}}>Change persona</Button>
            </div>
          </section>
        )}
      </section>
      {(validation||error)&&<Notice tone="caution">{validation||error}</Notice>}
    </form>
    {open&&account&&presetStore&&<OfferPresets key={account} store={presetStore} visible={step===SIDE||step===REVIEW}
      methodsReady={!!methodOptions} draft={presetDraft} apply={applyPreset} onNew={step===SIDE?()=>goTo(PAYMENT):undefined}/>}
  </Dialog>
 );
}
