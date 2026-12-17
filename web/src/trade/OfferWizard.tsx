import {useEffect,useLayoutEffect,useMemo,useRef,useState,useId,type KeyboardEvent} from "react";
import {makerFundingPolicy,offerPaymentSchedule,methodAvailable,type SWIFTProfile} from "./payment-timing";
import {formatWindow,useProgressDelay} from "../ui/time";
import {ArrowLeft, ArrowRight, Check, Coins, ChevronDown, Pencil, Search} from "lucide-react";
import {MarketArrow,marketArrowPress} from "../ui/MarketArrow";
import {Button,Dialog,Field,HelpTip,Notice} from "../ui/controls";
import {PersonaChoice} from "./PersonaChoice";
import { freshPersonaAppearance } from "../ui/animals/identity.mjs";
import {feedbackCue} from "../ui/feedback";
import {sats} from "../protocol";
import {depositSats,DEFAULT_ECONOMICS,percentText,tradeRange} from "./terms";
import {allowed,type OfferTimingPolicy,listingPolicyIssue,premiumRange,type OfferLimits} from "./offer-limits";
import {freshRate} from "./rates";
import {fiat,currencies,currencyInfo,minorText,currencyName,currencyMinor,paymentMethods,paymentMethod,satsForFiat,parsePremium,premiumLabel,premiumPercent,exchangeRateLabel,CONTRACT_DESCRIPTION_LIMIT,validContractDescription,type ExchangeRate,type OfferTerms} from "./catalog";

import {MethodAsset,PaymentImage,premiumExplanation} from "./PaymentMethod";

import {OfferPresets} from "./OfferPresets";
import type {OfferPreset} from "./presets";

function CurrencyAsset({code,option}:{code:string;option?:boolean}) {
 const flag=currencyInfo(code)?.flag;
 return flag?<PaymentImage className="currency-asset" src={`/assets/currencies/${flag}.svg`} option={option}/>:<Coins className="currency-asset" aria-hidden="true"/>;
}
const timerHelp="The clock starts when the Bitcoin and both deposits are secured. After the deadline, funds stay locked and you can still report or confirm payment.";
function DurationPicker({label,hint,min,max,step,value,onChange,presets}:{label:string;hint?:string;min:number;max:number;step:number;value:number;presets:number[];onChange:(n:number)=>void}){
 const hintId=useId();
 return <fieldset className="duration-picker">
   <legend>{label}</legend>
   {hint&&<span id={hintId} className="caption">{hint}</span>}
   <div className="offer-duration-row">
     {min!==max&&<input type="range" aria-label={label} aria-describedby={hint?hintId:undefined} min={min} max={max} step={step} value={value} aria-valuetext={formatWindow(value)} onChange={event=>onChange(Number(event.target.value))}/>}
     <output>{formatWindow(value)}</output>
   </div>
   {min<max&&<div className="offer-duration-presets">
     {[...new Set([min,...presets,max])].filter(n=>n>=min&&n<=max).sort((a,b)=>a-b).map(n=>
       <button type="button" key={n} aria-pressed={value===n} onClick={()=>onChange(n)}>{formatWindow(n)}</button>)}
   </div>}
 </fieldset>;
}

function CurrencyPicker({value,onChange,limits}:{limits:OfferLimits;value:string;onChange:(code:string)=>void}) {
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
     {currencies.filter(item=>allowed(limits.currencies,item.code)).map(({code})=><button type="button" key={code} role="option" aria-selected={value===code}
       onClick={()=>{if(code!==value)onChange(code);close();}}>
       <CurrencyAsset code={code} option/><strong>{code}</strong><span>{currencyName(code)}</span>
     </button>)}
   </div>}
 </div>;
}
function MethodPicker({value,onChange,currency,swiftProfiles,limits}:{limits:OfferLimits;value:string[];currency:string;swiftProfiles?:SWIFTProfile[];onChange:(next:string[])=>void}) {
 const [open,setOpen]=useState(false),[query,setQuery]=useState("");
 const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),searchBox=useRef<HTMLInputElement>(null),listID=useId();
 const filtered=useMemo(()=>{const q=query.trim().toLowerCase();return paymentMethods.filter(item=>(!q||item.name.toLowerCase().includes(q)||item.id.includes(q))&&allowed(limits.methods,item.id)&&methodAvailable(item.id,currency,swiftProfiles));},[query,currency,swiftProfiles,limits]);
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
     <span className="method-trigger-text"><strong>{selected||"Select payment methods"}</strong><small>{value.length?`${value.length} of ${limits.maxMethods} selected`:limits.maxMethods===1?"Choose one":`Choose up to ${limits.maxMethods}`}</small></span>
     <ChevronDown className="method-chev" aria-hidden="true"/>
   </button>
   {open&&<div className="method-menu">
     <div className="method-search"><Search aria-hidden="true"/><input ref={searchBox} type="text" value={query} placeholder="Search methods…" aria-label="Search payment methods"
       onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{
         if(event.key==="ArrowDown"){event.preventDefault();root.current?.querySelector<HTMLButtonElement>(".method-option")?.focus();}
       }}/>{query&&<Button variant="quiet" className="method-clear" aria-label="Clear payment method search" onClick={()=>setQuery("")}>Clear</Button>}</div>
     <ul className="method-options" role="listbox" id={listID} aria-label="Payment methods" aria-multiselectable="true">
       {filtered.map(item=>{const active=value.includes(item.id);return <li key={item.id}>
         <button type="button" role="option" aria-selected={active} disabled={!active&&value.length>=limits.maxMethods} className={active?"method-option is-active":"method-option"}
           onClick={()=>{onChange(active?value.filter(id=>id!==item.id):[...value,item.id]);close();feedbackCue("selection");}}>
           <MethodAsset id={item.id} option/><span className="method-name">{item.name}</span>{active&&<Check className="method-check" aria-hidden="true"/>}
         </button>
       </li>})}
       {!filtered.length&&<li className="method-empty">No payment method matches “{query}”.</li>}
     </ul>
   </div>}
 </div>;
}
const SIDE=0,AMOUNT=1,TIMING=2,PAYMENT=3,REVIEW=4;
const headings=["What would you like to do?","Amount & methods","Offer timing","Time to pay and confirm","Review your offer"];
function MarketRead({currency}:{currency?:string}){
 const delay=useProgressDelay(true);
 const message=delay>=20000?"The market is slow to respond. You can close this form and return while your wallet stays unlocked."
   :delay>=8000?currency?`Waiting for the ${currency} rate. You can still edit the amount and methods.`:"Waiting for the market’s fees and limits. Your selection will stay here."
   :delay>=2000?currency?`Checking the latest ${currency} price…`:"Checking fees, limits and payment windows…"
   :currency?"Getting the live rate…":"Loading market settings…";
 return <span className="loading-status" role="status">{message}</span>;
}

export type DraftStep=false|"wallet"|"discard"|"save";
export function OfferWizard({open,onClose,account,automaticSaleFunding,onCreate,onPrepare,creating:stage,error,presetStore,revision,readRate,readPolicy}:{
 readRate:(currency:string,signal:AbortSignal,refresh?:boolean)=>Promise<ExchangeRate>;
 readPolicy:(refresh:boolean)=>Promise<OfferTimingPolicy>;
 revision?:{terms:OfferTerms;review:boolean};
 open:boolean;onClose:()=>void;account?:string;automaticSaleFunding?:boolean;
 onCreate:(terms:OfferTerms,reviewDeposit:boolean)=>Promise<void>;onPrepare?:()=>Promise<void>;
 creating:DraftStep;error:string;presetStore?:(values?:OfferPreset[])=>Promise<OfferPreset[]>;
}) {
 const formID=useId();
 const creating=!!stage,delay=useProgressDelay(creating);
 const initial=revision?.terms;
 const [step,setStep]=useState(revision?(revision.review?REVIEW:TIMING):SIDE);
 const [reviewEdit,setReviewEdit]=useState(!!revision);
 const [role,setRole]=useState<"buyer"|"seller">(initial?.role??"buyer");
 const [appearance,setAppearance]=useState(()=>initial?.appearance||freshPersonaAppearance());
 // Allocate the wallet's reusable review member during data entry. No draft,
 // signature, reservation or deposit is submitted by this read.
 const preparing=open&&step>=AMOUNT&&!creating;
 useEffect(()=>{if(preparing)void onPrepare?.().catch(()=>{});},[preparing,account,onPrepare]);
 const [currency,setCurrency]=useState(initial?.currency??"USD"),[methods,setMethods]=useState<string[]>(initial?.paymentOptions.map(o=>o.method)??[]),
   [range,setRange]=useState(!!initial&&initial.minimumFiat!==initial.fiat),
   [minimum,setMinimum]=useState(initial?minorText(initial.minimumFiat,initial.currency):""),
   [maximum,setMaximum]=useState(initial?minorText(initial.fiat,initial.currency):"");
 const [description,setDescription]=useState(initial?.contractDescription??"");
 const descriptionInput=useRef<HTMLTextAreaElement>(null),editDescription=useRef(false);
 const contractDescription=description.replace(/^[ \t\n]+|[ \t\n]+$/g,"");
 const descriptionLength=Array.from(contractDescription).length;
 const descriptionValid=validContractDescription(contractDescription);
 const [enteredPremium,setPremium]=useState(initial?String((initial.premiumBps??0)/100):undefined);
 const [chosenListing,setPublicDuration]=useState(initial?.publicDuration);
 const [methodOptions,setMethodOptions]=useState<OfferTimingPolicy>();
 const limits=methodOptions?.offerLimits;
 const fixedPremium=limits&&limits.minPremiumBps===limits.maxPremiumBps;
 const premium=fixedPremium?String(limits.minPremiumBps/100):enteredPremium??(limits?String(Math.min(limits.maxPremiumBps,Math.max(0,limits.minPremiumBps))/100):"");
 const publicDuration=limits?Math.min(limits.maxListing,Math.max(limits.minListing,chosenListing??limits.defaultListing)):0;
 const economics=(methodOptions?methodOptions.economics:initial?.economics)??DEFAULT_ECONOMICS;
 const fundingPolicy=makerFundingPolicy(methods,methodOptions);
 const [requestedFunding,setFundingWindow]=useState(initial?.fundingWindow);
 const fundingWindow=requestedFunding&&fundingPolicy?.choices.includes(requestedFunding)?requestedFunding:fundingPolicy?.default;
 const [secondsByMethod,setSecondsByMethod]=useState<Record<string,number>>(()=>Object.fromEntries((initial?.paymentOptions??[]).map(o=>[o.method,o.seconds])));
 const [policyState,setPolicyState]=useState<"loading"|"ready"|"failed">("loading");
 const policyRead=useRef(0);
 function loadPolicy(refresh=false){
   const request=++policyRead.current;
   setPolicyState("loading");
   readPolicy(refresh).then(policy=>{
     if(request!==policyRead.current)return;
     setMethodOptions(policy);
     setPolicyState("ready");
     const current=policy.offerLimits;
     // Choose a default only once. A policy update must never reinterpret
     // an entered amount as a different currency.
     if(!initial&&!methodOptions&&current.currencies.length)
       setCurrency(code=>allowed(current.currencies,code)?code:current.currencies[0]);
     if(!initial&&methodOptions)
       setMethods(values=>values.filter(id=>allowed(current.methods,id)&&methodAvailable(id,currency,policy.swiftProfiles)));
   }).catch(()=>{if(request===policyRead.current)setPolicyState("failed");});
 }
 useEffect(()=>{
   if(!open||creating)return;
   loadPolicy();
   return()=>{policyRead.current++;};
 },[open,creating,readPolicy]);
 const swift=methods.includes("swift")?methodOptions?.swiftProfiles?.find(profile=>profile.currency===currency):undefined;
 const {groups,paymentOptions}=offerPaymentSchedule(methods,secondsByMethod,methodOptions?.paymentWindows,swift);
 const [rate,setRate]=useState<ExchangeRate|undefined>(initial?.rate),[rateError,setRateError]=useState(""),[loading,setLoading]=useState(false),[refresh,setRefresh]=useState(0),[validation,setValidation]=useState("");
 const rateRefresh=useRef(initial?0:-1);
 const heading=useRef<HTMLHeadingElement>(null),moved=useRef(false);
 useLayoutEffect(()=>{if(moved.current){
   const target=editDescription.current?descriptionInput.current:heading.current;
   target?.focus({preventScroll:true});target?.scrollIntoView({block:"nearest",behavior:"instant"});
   moved.current=false;editDescription.current=false;
 }},[step]);
 // Fetch the selected currency as soon as the market policy confirms it.
 // Crossing into the amount step keeps a pending read alive. Review freezes it.
 const quoteNeeded=open&&!!methodOptions&&(!!revision||step<REVIEW)&&!creating;
 useEffect(()=>{
   if(!quoteNeeded)return;
   if(rate?.currency===currency&&freshRate(rate)&&refresh===rateRefresh.current){
     setLoading(false);setRateError("");return;
   }
   const abort=new AbortController();setLoading(true);setRateError("");
   readRate(currency,abort.signal,refresh>0&&refresh!==rateRefresh.current).then(value=>{if(abort.signal.aborted)return;setRate(value);rateRefresh.current=refresh;}).catch(e=>{if(!abort.signal.aborted)setRateError(e.message);}).finally(()=>{if(!abort.signal.aborted)setLoading(false);});
   return ()=>abort.abort();
 },[quoteNeeded,currency,refresh,readRate]);
 let terms:OfferTerms|undefined,amountError="",premiumBps=0;
 if(methodOptions&&limits)try {
   premiumBps=parsePremium(premium);
   const issue=listingPolicyIssue(limits,currency,methods,premiumBps,publicDuration);
   if(issue)throw new Error(issue);
   if(!methods.length)throw new Error("Choose at least one payment method.");
   if(!fundingWindow)throw new Error("Choose a supported maker funding window.");
   if(paymentOptions.length!==methods.length)throw new Error("Choose a payment timer within the available hours.");
   if(!rate||rate.currency!==currency)throw new Error("Choose a currency and load its live rate.");
   if(!minimum.trim())throw new Error(range?"Enter the minimum amount.":"Enter an amount.");
   if(range&&!maximum.trim())throw new Error("Enter the maximum amount.");
   const min=currencyMinor(minimum,currency),max=currencyMinor(range?maximum:minimum,currency);
   if(BigInt(max)>BigInt(limits.maxFiatMinor))throw new Error(`Enter up to ${minorText(String(limits.maxFiatMinor),currency)} ${currency}.`);
   if(BigInt(min)>BigInt(max))throw new Error("The minimum must not exceed the maximum.");
   const minSats=satsForFiat(min,rate,premiumBps),maxSats=satsForFiat(max,rate,premiumBps);
   if(BigInt(minSats)<BigInt(economics.minSats)||BigInt(maxSats)>BigInt(economics.maxSats))throw new Error(`Choose an amount worth ${tradeRange(economics)} at your offer price.`);
   if(!descriptionValid)throw new Error("Enter a plain-text contract description of up to 1,000 characters.");
   // A timing-only revision must never introduce a reserve or raise its limit.
   const reserveSale=automaticSaleFunding&&role==="seller"&&!range&&(!initial||initial.autoPairSellerMaxSats===maxSats);
   terms={economics:methodOptions.economics,contractDescription:contractDescription||undefined,role,minimum:minSats,principal:maxSats,minimumFiat:min,fiat:max,currency,publicDuration,appearance,rate,premiumBps,
     paymentOptions,fundingWindow,swift,reserve:methodOptions.escrowReserve,
     autoPairSellerMaxSats:reserveSale?maxSats:undefined};
 } catch(e){amountError=e instanceof Error?e.message:"Check your amount.";}
 function goTo(next:number){setValidation("");moved.current=true;setStep(next);feedbackCue("selection");}
 function edit(next:number){setReviewEdit(true);goTo(next);}
 function next(){
   if(step===AMOUNT&&!methodOptions)return;
   if((step>=AMOUNT&&step<=PAYMENT)&&!terms){setValidation(amountError);return;}
   if(reviewEdit&&terms){setReviewEdit(false);goTo(REVIEW);}
   else goTo(step+1);
 }
 function applyPreset(value:OfferPreset){
   if(!limits)throw new Error("Wait for the market settings to load.");
   const premiumValue=value.premiumBps/100;
   const methods=value.paymentOptions.map(o=>o.method);
   const issue=listingPolicyIssue(limits,value.currency,methods,value.premiumBps,value.publicDuration);
   if(issue)throw new Error(`This template needs updating. ${issue}`);
   if(methods.some(id=>!methodAvailable(id,value.currency,methodOptions?.swiftProfiles)))
     throw new Error("This template includes a payment method unavailable for its currency.");
   setSecondsByMethod(Object.fromEntries(value.paymentOptions.map(o=>[o.method,o.seconds])));
   setRole(value.role);setCurrency(value.currency);setMethods(methods);setPublicDuration(value.publicDuration);
   setRange(value.range);setMinimum(value.minimum);setMaximum(value.maximum);setPremium(String(premiumValue));
   setFundingWindow(value.fundingWindow);
   setDescription("");
   if(rate?.currency!==value.currency)setRate(undefined);
   setAppearance(freshPersonaAppearance());setReviewEdit(false);goTo(SIDE);
 }
 const presetDraft=step===REVIEW&&terms
   ?{role,currency,publicDuration,range,minimum,maximum,premiumBps,fundingWindow:terms.fundingWindow,paymentOptions}
   :undefined;
 const listingSummary=<dl className="offer-review-timing">
                <div><dt>Offer listed for</dt><dd>{formatWindow(publicDuration)}</dd></div>
                {fundingWindow&&<div><dt>Your time to secure the trade</dt><dd>{formatWindow(fundingWindow)}</dd></div>}
              </dl>;
 const paymentSummary=<dl className="offer-review-timing">
                {Array.from(groups,([key,group])=><div key={key}>
                  <dt>{group.methods.map(id=>paymentMethod(id)?.name??id).join(" · ")}{group.methods.includes("swift")&&swift&&` · ${swift.route}`}</dt>
                  <dd>{formatWindow(group.seconds)}
                    {group.chatSeconds!==undefined&&group.chatSeconds!==group.seconds&&` · Chat ${formatWindow(group.chatSeconds)}`}
                  </dd>
                </div>)}
              </dl>;
 const side=role==="buyer"?"Buy":"Sell";
 const disabled=creating||!!revision&&(loading||!!rateError)||
   step===AMOUNT&&(!methodOptions||!rate||loading||!!rateError||!methods.length)||
   step===REVIEW&&(!terms||policyState!=="ready");
 const saving=stage==="wallet"?"Checking wallet…":stage==="discard"?"Closing old draft…":"Saving draft…";
 const progress=delay<2000?undefined:stage==="wallet"
   ?"Checking your wallet and any reserved funds before saving."
   :stage==="discard"?"Waiting for confirmation that the old draft is closed."
   :delay<8000?"Saving your draft with the marketplace. Nothing is published."
   :"Wallet checked. Waiting for the marketplace to confirm your draft.";
 return (
  <Dialog
    open={open}
    onClose={onClose}
    title={revision?"Review offer timing":"Create an offer"}
    description={
      step>=REVIEW&&terms
        ? `Your ${sats(String(depositSats(BigInt(terms.principal),economics)))}-sat deposit stays in your wallet until you confirm.`
        : undefined
    }
    footer={
      <>
      {progress&&<p className="caption" role="status">{progress}
        {delay>=20000&&" This is taking longer than usual. You can close this form and check Your trades. Keep the wallet unlocked."}
      </p>}
      <div className="offer-wizard-actions">
        {(revision?step===REVIEW:step>SIDE)&&(
          <Button aria-label="Back" disabled={creating} onClick={()=>{goTo(step-1);}}>
            <ArrowLeft aria-hidden="true"/>{(revision||step!==REVIEW)&&"Back"}
          </Button>
        )}
        {!revision&&step===REVIEW&&<Button variant="quiet" disabled={disabled}
          onClick={()=>{if(terms)void onCreate(terms,false);}}>Save draft</Button>}
        <Button
          variant="primary"
          type="submit"
          form={formID}
          disabled={disabled}
          aria-busy={creating}
        >
          {creating&&delay>=300?saving:revision&&step===REVIEW?"Save revised draft":step===REVIEW?"Review deposit":reviewEdit?"Review changes":"Continue"}
          {step<REVIEW&&<ArrowRight aria-hidden="true"/>}
        </Button>
      </div>
      </>
    }
  >
    <form
      id={formID}
      className="offer-wizard"
      inert={creating}
      onSubmit={event=>{
        event.preventDefault();
        if(disabled)return;
        if(step<REVIEW)next();
        else if(terms)void onCreate(terms,!revision);
      }}
    >
      <section
        key={step}
        className="offer-step"
        aria-label={["Offer side","Offer amount and methods","Offer timing","Payment","Offer review"][step]}
      >
        {!revision&&<div className="offer-progress">
          <small>Step {step+1} of {headings.length}</small>
          <span aria-hidden="true">{headings.map((heading,i)=><span className={i<=step?"is-reached":undefined} key={heading}/>)}</span>
        </div>}
        <h3 id="offer-step-heading" ref={heading} tabIndex={-1}>
          {headings[step]}
        </h3>
        {step===SIDE&&(
          <fieldset className="offer-side">
            <legend className="sr-only">Your offer</legend>
            {(["buyer","seller"] as const).map(value=>(
              <label className="choice-option" key={value} {...marketArrowPress}>
                <input type="radio" name="side" value={value} checked={role===value} onChange={()=>setRole(value)}/>
                <MarketArrow side={value==="buyer"?"buy":"sell"}/>
                <span>
                  <strong>{value==="buyer"?"Buy Bitcoin":"Sell Bitcoin"}</strong>
                  <small>{value==="buyer"?"Pay in your chosen currency":"Receive your chosen currency"}</small>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {step!==SIDE&&policyState==="loading"&&<MarketRead/>}
        {step===AMOUNT&&limits&&(
          <>
            <div className="offer-amount-mode" role="group" aria-label="Amount type">
              <Button aria-pressed={!range} onClick={()=>setRange(false)}>Fixed amount</Button>
              <Button aria-pressed={range} onClick={()=>setRange(true)}>Amount range</Button>
            </div>
            <div className="offer-money-fields">
              <CurrencyPicker limits={limits} value={currency} onChange={code=>{
                setCurrency(code);setMethods(methods.filter(method=>methodAvailable(method,code,methodOptions?.swiftProfiles)));setMinimum("");setMaximum("");setRate(undefined);setValidation("");
              }}/>
              <Field label={`${range?"Minimum amount":"Amount"} (${currency})`}>
                <input inputMode={currencyInfo(currency)?.decimals?"decimal":"numeric"} value={minimum} onChange={event=>{setMinimum(event.target.value);setValidation("");}} autoComplete="off"/>
              </Field>
              {range&&<Field label={`Maximum amount (${currency})`}>
                <input inputMode={currencyInfo(currency)?.decimals?"decimal":"numeric"} value={maximum} onChange={event=>{setMaximum(event.target.value);setValidation("");}} autoComplete="off"/>
              </Field>}
            </div>
            {methodOptions?.economics&&<p className="caption">Trade range · {tradeRange(economics)} at your offer price</p>}
            <MethodPicker limits={limits} value={methods} currency={currency} swiftProfiles={methodOptions?.swiftProfiles} onChange={next=>{setMethods(next);setValidation("");}}/>
            <div className="offer-price-fields">
              <Field label="Premium (%)" help={premiumExplanation}>
                <input inputMode="decimal" value={premium} readOnly={fixedPremium} onChange={event=>{setPremium(event.target.value);setValidation("");}} autoComplete="off" aria-describedby={`${formID}-premium`}/>
              </Field>
              <p className="caption" id={`${formID}-premium`}>{fixedPremium?"Fixed by the market":premiumRange(limits)}</p>
            </div>
            <div className="offer-rate" aria-live="polite">
              <div>
                {loading?<MarketRead key={currency} currency={currency}/>:rateError?<span>{rateError}</span>:rate?.currency===currency&&<>
                  <strong>{exchangeRateLabel(rate,terms?premiumBps:0)}</strong>
                  <small>{terms?premiumLabel(premiumBps):"Market price"}</small>
                </>}
                {terms&&<small className="offer-estimate">≈ {sats(terms.minimum)}{terms.minimum!==terms.principal?`–${sats(terms.principal)}`:""} sats</small>}
              </div>
              <Button variant="quiet" disabled={loading} onClick={()=>setRefresh(n=>n+1)}>
                {rateError?"Try again":"Update rate"}
              </Button>
            </div>
          </>
        )}
        {step===TIMING&&limits&&(
          <>
            {listingSummary}
            {fundingWindow&&<div className="caption">
              {role==="seller"
                ?`Once someone accepts, you have ${formatWindow(fundingWindow)} to lock the Bitcoin you’re selling in escrow.`
                :`Once someone accepts, open your wallet within ${formatWindow(fundingWindow)} and leave it unlocked until it secures your deposit automatically.`}
              {" "}Missing this deadline puts {percentText(economics.slashBps)}% of your matched deposit at risk. <HelpTip label="deposit penalty">
                The taker receives {percentText(10000-economics.slashPlatformBps)}% of the penalty and the platform receives {percentText(economics.slashPlatformBps)}%. You keep the rest of the deposit.
              </HelpTip>
            </div>}
            <details className="offer-adjustment" open={reviewEdit||undefined}>
              <summary>Change timing</summary>
            <DurationPicker label="Keep my offer listed for" presets={[6*3600,12*3600]} min={limits.minListing} max={limits.maxListing} step={60} value={publicDuration} onChange={setPublicDuration}/>
            <div className="offer-funding-control">
              <label htmlFor={formID+"-funding"}>Time to secure the trade</label>
              <select id={formID+"-funding"} value={fundingWindow} onChange={e=>setFundingWindow(Number(e.target.value))}>
                {fundingPolicy?.choices.map(seconds=><option key={seconds} value={seconds}>{formatWindow(seconds)}</option>)}
              </select>

            </div>
            </details>
          </>
        )}
        {step===PAYMENT&&(
          <>
            <div className="help-label caption">Allow time for the seller to confirm receipt.<HelpTip label="chat timer">{timerHelp}</HelpTip></div>
            {paymentSummary}
            {Array.from(groups.values()).some(g=>g.min<g.max)&&<details className="offer-adjustment" open={reviewEdit&&!editDescription.current||undefined}>
              <summary>Change timing</summary>
            {Array.from(groups,([key,group])=>group.min<group.max&&<DurationPicker key={key} label={group.methods.map(id=>paymentMethod(id)?.name??id).join(" · ")}
              hint={group.methods.includes("swift")?swift?.route:undefined}
              presets={[group.default]} min={group.min} max={group.max} step={3600} value={group.seconds}
              onChange={seconds=>setSecondsByMethod(old=>({...old,...Object.fromEntries(group.methods.map(id=>[id,seconds]))}))}/>)}
            </details>}
            <details className="offer-adjustment" open={!!description||editDescription.current||undefined}>
              <summary>Instructions for the taker (optional)</summary>
            <Field label="Public instructions"
              hint={<>Leave out private payment details. <span>{descriptionLength.toLocaleString("en-US")} / {CONTRACT_DESCRIPTION_LIMIT.toLocaleString("en-US")}</span></>}>
              <textarea ref={descriptionInput} rows={3} value={description}
                aria-invalid={!descriptionValid||undefined}
                onChange={event=>{setDescription(event.target.value);setValidation("");}} />
            </Field>
            </details>
          </>
        )}
        {step===REVIEW&&terms&&(
          <>
            {!revision&&<PersonaChoice offer appearance={appearance} disabled={creating} onChange={setAppearance}/>}
            <section className="offer-review-group" aria-labelledby={`${formID}-review-payment`}>
              <header className="offer-review-heading">
                <h4 id={`${formID}-review-payment`}>Payment</h4>
                {!revision&&<Button variant="quiet" className="icon-button" aria-label="Edit payment and amount" title="Edit payment and amount" onClick={()=>edit(AMOUNT)}>
                  <Pencil aria-hidden="true"/>
                </Button>}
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
                {(revision||terms.economics)&&<div><dt>Deposit · {percentText(economics.depositBps)}%</dt><dd>{sats(String(depositSats(BigInt(terms.principal),economics)))} sats</dd></div>}
                {terms.autoPairSellerMaxSats&&<div><dt>Reserved for automatic funding</dt><dd>{sats(terms.autoPairSellerMaxSats)} sats</dd></div>}
                <div><dt>Platform fee</dt><dd>{percentText(economics.makerFeeBps)}% of the trade amount</dd></div>
              </dl>
            </section>
            {terms.contractDescription&&<section className="offer-review-group contract-description" aria-labelledby={`${formID}-review-description`}>
              <header className="offer-review-heading">
                <h4 id={`${formID}-review-description`}>Your instructions</h4>
                {!revision&&<Button variant="quiet" className="icon-button" aria-label="Edit your instructions" title="Edit your instructions"
                  onClick={()=>{editDescription.current=true;edit(PAYMENT);}}>
                  <Pencil aria-hidden="true"/>
                </Button>}
              </header>
              <p className="contract-description-text">{terms.contractDescription}</p>
            </section>}
            <section className="offer-review-group" aria-label="Timing settings">
              <header className="offer-review-heading">
                <h4>Timing</h4>
                <Button variant="quiet" className="icon-button" aria-label="Edit timing" title="Edit timing" onClick={()=>edit(TIMING)}><Pencil aria-hidden="true"/></Button>
              </header>
              {listingSummary}
              <header className="offer-review-heading">
                <h4>Time to pay and confirm</h4>
                <Button variant="quiet" className="icon-button" aria-label="Edit payment windows" onClick={()=>edit(PAYMENT)}><Pencil aria-hidden="true"/></Button>
              </header>
              {paymentSummary}
            </section>
          </>
        )}
      </section>
      {step!==SIDE&&policyState==="failed"&&<Notice tone="caution">Could not load fees, limits or timing options. <Button onClick={()=>loadPolicy(true)}>Try again</Button></Notice>}
      {revision&&rateError&&<Notice tone="caution">Couldn’t update the exchange rate. <Button onClick={()=>setRefresh(n=>n+1)}>Try again</Button></Notice>}
      {(revision||step===REVIEW)&&amountError&&!loading&&!rateError&&<Notice tone="caution">{amountError}
        {!revision&&<Button onClick={()=>edit(AMOUNT)}>Edit amount and methods</Button>}
      </Notice>}
      {(validation||error)&&<Notice tone="caution">{validation||error}
        {error&&policyState==="ready"&&<Button onClick={()=>loadPolicy(true)}>Refresh market settings</Button>}
        {revision&&error&&<Button disabled={creating||loading} onClick={()=>setRefresh(n=>n+1)}>Update rate</Button>}
      </Notice>}
    </form>
    {open&&!revision&&account&&presetStore&&<OfferPresets key={account} store={presetStore} visible={!creating&&(step===SIDE||step===REVIEW)}
      methodsReady={!!methodOptions} draft={presetDraft} apply={applyPreset} onNew={step===SIDE?()=>goTo(AMOUNT):undefined}/>}
  </Dialog>
 );
}
