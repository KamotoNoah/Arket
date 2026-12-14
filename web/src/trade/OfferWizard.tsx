import {useEffect,useLayoutEffect,useMemo,useRef,useState,useId,type KeyboardEvent} from "react";
import {makerFundingPolicy,methodAvailable,type SWIFTProfile} from "./payment-timing";
import type {OfferTimingPolicy} from "./client";
import {formatWindow} from "../ui/time";
import {ArrowDownLeft, ArrowUpRight, ArrowLeft, ArrowRight, Check, Coins, ChevronDown, Pencil, Search} from "lucide-react";
import {Button,Dialog,Field,HelpTip,Notice} from "../ui/controls";
import {Persona,freshPersonaAppearance} from "../ui/Persona";
import {feedbackCue} from "../ui/feedback";
import {fiat,sats} from "../protocol";
import {depositSats,DEFAULT_ECONOMICS,percentText,tradeRange} from "./terms";
import {allowed,DEFAULT_OFFER_LIMITS,listingPolicyIssue,premiumRange,type OfferLimits} from "./offer-limits";
import {currencies,currencyInfo,minorText,currencyName,currencyMinor,paymentMethods,paymentMethod,satsForFiat,parsePremium,premiumLabel,premiumPercent,adjustedRate,CONTRACT_DESCRIPTION_LIMIT,validContractDescription,type ExchangeRate,type OfferTerms} from "./catalog";

import {MethodAsset} from "./PaymentMethod";

import {OfferPresets} from "./OfferPresets";
import type {OfferPreset} from "./presets";

export function CurrencyAsset({code}:{code:string}) {
 const flag=currencyInfo(code)?.flag;
 return flag?<img className="currency-asset" src={`/assets/currencies/${flag}.svg`} alt=""/>:<Coins className="currency-asset" aria-hidden="true"/>;
}
const timerHelp="The clock starts when the Bitcoin and both deposits are secured. It covers payment and confirmation. When time runs out, funds stay locked; you can still report or confirm payment.";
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
       <CurrencyAsset code={code}/><strong>{code}</strong><span>{currencyName(code)}</span>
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
           <MethodAsset id={item.id}/><span className="method-name">{item.name}</span>{active&&<Check className="method-check" aria-hidden="true"/>}
         </button>
       </li>})}
       {!filtered.length&&<li className="method-empty">No payment method matches “{query}”.</li>}
     </ul>
   </div>}
 </div>;
}
const SIDE=0,AMOUNT=1,TIMING=2,PAYMENT=3,REVIEW=4,PERSONA=5;
const headings=["What would you like to do?","Amount & methods","Offer timing","Time to pay and confirm","Review your offer","Your persona for this trade"];
export function OfferWizard({open,onClose,account,onCreate,onPrepare,creating,error,presetStore,revision,readRate,readPolicy}:{readRate:(currency:string,signal:AbortSignal)=>Promise<ExchangeRate>;readPolicy:()=>Promise<OfferTimingPolicy>;revision?:{terms:OfferTerms;review:boolean};open:boolean;onClose:()=>void;account?:string;onCreate:(terms:OfferTerms)=>Promise<void>;onPrepare?:()=>Promise<void>;creating:boolean;error:string;presetStore?:(values?:OfferPreset[])=>Promise<OfferPreset[]>}) {
 const formID=useId();
 const initial=revision?.terms;
 const [step,setStep]=useState(revision?(revision.review?REVIEW:TIMING):SIDE);
 const [reviewEdit,setReviewEdit]=useState(!!revision);
 const [role,setRole]=useState<"buyer"|"seller">(initial?.role??"buyer");
 const [saleReserve,setSaleReserve]=useState(initial?.autoPairSellerMaxSats);
 const [appearance,setAppearance]=useState(()=>initial?.appearance||freshPersonaAppearance());
 useEffect(()=>{if(open&&step>=REVIEW)void onPrepare?.().catch(()=>{});},[open,step>=REVIEW,account,onPrepare]);
 const [currency,setCurrency]=useState(initial?.currency??"USD"),[methods,setMethods]=useState<string[]>(initial?.paymentMethods??[]),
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
 const limits=methodOptions?.offerLimits??DEFAULT_OFFER_LIMITS;
 const fixedPremium=limits.minPremiumBps===limits.maxPremiumBps;
 const premium=enteredPremium??String(Math.min(limits.maxPremiumBps,Math.max(0,limits.minPremiumBps))/100);
 const publicDuration=Math.min(limits.maxListing,Math.max(limits.minListing,chosenListing??limits.defaultListing));
 const economics=(methodOptions?methodOptions.economics:initial?.economics)??DEFAULT_ECONOMICS;
 const policyFor=(id:string)=>methodOptions?.paymentWindows.find(option=>option.method===id);
 const fundingPolicy=makerFundingPolicy(methods,methodOptions);
 const [requestedFunding,setFundingWindow]=useState(initial?.fundingWindow);
 const fundingWindow=requestedFunding&&fundingPolicy?.choices.includes(requestedFunding)?requestedFunding:fundingPolicy?.default;
 const [secondsByMethod,setSecondsByMethod]=useState<Record<string,number>>(()=>Object.fromEntries((initial?.paymentOptions??[]).map(o=>[o.method,o.seconds])));
 const [policyError,setPolicyError]=useState(false),[policyRetry,setPolicyRetry]=useState(0);
 useEffect(()=>{
   if(!open)return;
   let live=true;
   setPolicyError(false);
   readPolicy().then(policy=>{
     if(!live)return;
     setMethodOptions(policy);
     const current=policy.offerLimits;
     if(!initial&&current?.currencies.length)setCurrency(code=>allowed(current.currencies,code)?code:current.currencies[0]);
   }).catch(()=>{if(live)setPolicyError(true);});
   return()=>{live=false;};
 },[open,policyRetry,readPolicy]);
 const swift=methods.includes("swift")?methodOptions?.swiftProfiles?.find(profile=>profile.currency===currency):undefined;
 const groups=new Map<string,{methods:string[];min:number;max:number;default:number;chatSeconds?:number}>();
 for(const method of methods){
   const policy=policyFor(method);
   if(!policy)continue;
   const category=method==="sepa"?"SEPA regular":method==="swift"?"SWIFT":{instant:"Instant",regular:"Regular",slow:"Slow"}[policy.class];
   const fixed=method==="swift"&&swift?swift.hours*3600:undefined;
   const min=fixed??policy.min,max=fixed??policy.ceil;
   const key=[category,min,max,policy.default,policy.chatSeconds].join("/");
   const group=groups.get(key)??{methods:[],min,max,default:fixed??policy.default,chatSeconds:policy.chatSeconds};
   group.methods.push(method);
   groups.set(key,group);
 }
 const paymentSeconds=new Map<string,number>();
 for(const group of groups.values()){
   const chosen=group.methods.map(id=>secondsByMethod[id]).filter(n=>n>=group.min&&n<=group.max);
   const seconds=chosen.length?Math.max(...chosen):group.default;
   for(const method of group.methods)paymentSeconds.set(method,seconds);
 }
 const paymentOptions=methods.flatMap(method=>{
   const policy=policyFor(method);
   return policy?[{method,class:policy.class,seconds:paymentSeconds.get(method)!,chatSeconds:policy.chatSeconds}]:[];
 });
 const selectedWindow=paymentOptions[0]?.seconds;
 const windowValid=methods.length>0&&methods.length<=limits.maxMethods&&paymentOptions.length===methods.length&&paymentOptions.every(o=>{
   const p=policyFor(o.method)!;
   return o.method==="swift"?!!swift:o.seconds>=p.min&&o.seconds<=p.ceil&&Number.isInteger(o.seconds/3600);
 });
 const [rate,setRate]=useState<ExchangeRate|undefined>(initial?.rate),[rateError,setRateError]=useState(""),[loading,setLoading]=useState(false),[refresh,setRefresh]=useState(0),[validation,setValidation]=useState("");
 const rateRefresh=useRef(initial?0:-1);
 const heading=useRef<HTMLHeadingElement>(null),moved=useRef(false);
 useLayoutEffect(()=>{if(moved.current){
   const target=editDescription.current?descriptionInput.current:heading.current;
   target?.focus({preventScroll:true});target?.scrollIntoView({block:"nearest",behavior:"instant"});
   moved.current=false;editDescription.current=false;
 }},[step]);
 useEffect(()=>{
   if(!open||step<AMOUNT||(!revision&&step>=REVIEW))return;
   if(rate?.currency===currency&&Date.now()-Date.parse(rate.as_of)<=15*60000&&Date.parse(rate.as_of)<=Date.now()+120000&&refresh===rateRefresh.current)return;
   const abort=new AbortController();setLoading(true);setRateError("");
   readRate(currency,abort.signal).then(value=>{if(abort.signal.aborted)return;setRate(value);rateRefresh.current=refresh;}).catch(e=>{if(!abort.signal.aborted)setRateError(e.message);}).finally(()=>{if(!abort.signal.aborted)setLoading(false);});
   return ()=>abort.abort();
 // Keep the observed rate while editing payment terms. Review freezes it.
 },[open,currency,refresh,step>=AMOUNT&&step<REVIEW,revision,readRate]);
 let terms:OfferTerms|undefined,amountError="",premiumBps=0;
 try { premiumBps=parsePremium(premium);
   const issue=listingPolicyIssue(limits,currency,methods,premiumBps,publicDuration);
   if(issue)throw new Error(issue);
   if(!methods.length)throw new Error("Choose at least one payment method.");
   if(!rate||rate.currency!==currency)throw new Error("Choose a currency and load its live rate.");
   if(!minimum.trim())throw new Error(range?"Enter the minimum amount.":"Enter an amount.");
   if(range&&!maximum.trim())throw new Error("Enter the maximum amount.");
   const min=currencyMinor(minimum,currency),max=currencyMinor(range?maximum:minimum,currency);
   if(BigInt(max)>BigInt(limits.maxFiatMinor))throw new Error(`Enter up to ${minorText(String(limits.maxFiatMinor),currency)} ${currency}.`);
   if(BigInt(min)>BigInt(max))throw new Error("The minimum must not exceed the maximum.");
   const minSats=satsForFiat(min,rate,premiumBps),maxSats=satsForFiat(max,rate,premiumBps);
   if(BigInt(minSats)<BigInt(economics.minSats)||BigInt(maxSats)>BigInt(economics.maxSats))throw new Error(`Choose an amount worth ${tradeRange(economics)} at your offer price.`);
   if(!descriptionValid)throw new Error("Enter a plain-text contract description of up to 1,000 characters.");
   terms={economics:methodOptions?.economics,contractDescription:contractDescription||undefined,role,minimum:minSats,principal:maxSats,minimumFiat:min,fiat:max,currency,paymentMethod:methods[0],paymentMethods:methods,publicDuration,appearance,rate,premiumBps,
     window:selectedWindow,paymentOptions,fundingWindow,swift,reserve:methodOptions?.escrowReserve,
     autoPairSellerMaxSats:role==="seller"&&!range&&saleReserve===maxSats?saleReserve:undefined};
 } catch(e){amountError=e instanceof Error?e.message:"Check your amount.";}
 function goTo(next:number){setValidation("");moved.current=true;setStep(next);feedbackCue("selection");}
 function edit(next:number){setSaleReserve(undefined);setReviewEdit(true);goTo(next);}
 function next(){
   if(step===AMOUNT&&!methodOptions)return;
   if((step>=AMOUNT&&step<=PAYMENT)&&!terms){setValidation(amountError);return;}
   if(step>=PAYMENT&&!windowValid){setValidation("Choose a chat timer within the available hours.");return;}
   if(reviewEdit&&terms&&windowValid){setReviewEdit(false);goTo(REVIEW);}
   else goTo(step+1);
 }
 function applyPreset(value:OfferPreset){
   const premiumValue=value.premiumBps/100;
   const issue=listingPolicyIssue(limits,value.currency,value.methods,value.premiumBps,value.publicDuration);
   if(issue)throw new Error(`This template needs updating. ${issue}`);
   if(value.methods.some(id=>!methodAvailable(id,value.currency,methodOptions?.swiftProfiles)))
     throw new Error("This template includes a payment method unavailable for its currency.");
   setSecondsByMethod(Object.fromEntries((value.paymentOptions??[]).map(o=>[o.method,o.seconds])));
   setRole(value.role);setCurrency(value.currency);setMethods(value.methods);setPublicDuration(value.publicDuration);
   setRange(value.range);setMinimum(value.minimum);setMaximum(value.maximum);setPremium(String(premiumValue));
   setFundingWindow(value.fundingWindow);
   setSaleReserve(undefined);
   setDescription("");
   if(rate?.currency!==value.currency)setRate(undefined);
   setAppearance(freshPersonaAppearance());setReviewEdit(false);goTo(SIDE);
 }
 const presetDraft=step===REVIEW&&terms&&windowValid&&selectedWindow!==undefined
   ?{role,currency,methods,publicDuration,range,minimum,maximum,premiumBps,window:selectedWindow,fundingWindow,paymentOptions}
   :undefined;
 const listingSummary=<dl className="offer-review-timing">
                <div><dt>Offer listed for</dt><dd>{formatWindow(publicDuration)}</dd></div>
                {fundingWindow&&<div><dt>Your time to secure the trade</dt><dd>{formatWindow(fundingWindow)}</dd></div>}
              </dl>;
 const paymentSummary=<dl className="offer-review-timing">
                {Array.from(groups,([key,group])=><div key={key}>
                  <dt>{group.methods.map(id=>paymentMethod(id)?.name??id).join(" · ")}{group.methods.includes("swift")&&swift&&` · ${swift.route}`}</dt>
                  <dd>{formatWindow(paymentSeconds.get(group.methods[0])!)}
                    {group.chatSeconds!==undefined&&group.chatSeconds!==paymentSeconds.get(group.methods[0])&&` · Chat ${formatWindow(group.chatSeconds)}`}
                  </dd>
                </div>)}
              </dl>;
 const side=role==="buyer"?"Buy":"Sell";
 return (
  <Dialog
    open={open}
    onClose={onClose}
    title={revision?"Review offer timing":"Create an offer"}
    description={
      step>=REVIEW&&terms
        ? `Next, review your ${sats(String(depositSats(BigInt(terms.principal),economics)))}-sat deposit. Nothing is locked yet.`
        : "Choose your terms."
    }
    footer={
      <div className="offer-wizard-actions">
        {(revision?step===REVIEW:step>SIDE)&&(
          <Button disabled={creating} onClick={()=>{goTo(step-1);}}>
            <ArrowLeft aria-hidden="true"/>Back
          </Button>
        )}
        <Button
          variant="primary"
          type="submit"
          form={formID}
          disabled={
            creating || (revision&&(loading||!!rateError)) ||
            (step===AMOUNT&&(!methodOptions||!rate||loading||!!rateError||!methods.length)) ||
            (step>=REVIEW&&(!terms||!windowValid)) ||
            (step===TIMING&&!fundingWindow) || (step===PAYMENT&&!windowValid)
          }
        >
          {revision&&step===REVIEW?(creating?"Saving offer…":"Save revised draft"):step===PERSONA?(creating?"Preparing your offer…":"Create offer draft"):step===REVIEW?"Confirm offer terms":reviewEdit?"Review changes":"Continue"}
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
        if(revision&&step===REVIEW){if(terms&&windowValid&&!creating&&!loading&&!rateError)void onCreate(terms);}
        else if(step<PERSONA)next();
        else if(terms&&windowValid&&!creating)void onCreate(terms);
      }}
    >
      <section
        key={step}
        className="offer-step"
        aria-label={["Offer side","Offer amount and methods","Offer timing","Payment","Offer review","Offer persona"][step]}
      >
        {!revision&&<small className="caption">Step {step+1} of {headings.length}</small>}
        <h3 id="offer-step-heading" ref={heading} tabIndex={-1}>
          {headings[step]}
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
        {step===AMOUNT&&(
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
              <Field label="Premium (%)">
                <input inputMode="decimal" value={premium} readOnly={fixedPremium} onChange={event=>{setPremium(event.target.value);setValidation("");}} autoComplete="off" aria-describedby={`${formID}-premium`}/>
              </Field>
              <p className="caption" id={`${formID}-premium`}>{fixedPremium?"This market uses a fixed premium.":`${premiumRange(limits)}. Positive is above the market price.`}</p>
            </div>
            <div className="offer-rate" aria-live="polite">
              <div>
                {loading?<span className="loading-status">Getting the live rate…</span>:rateError?<span>{rateError}</span>:rate?.currency===currency&&<>
                  <strong>1 BTC = {Number(adjustedRate(rate,terms?premiumBps:0)).toLocaleString("en-US",{maximumFractionDigits:8})} {currency}</strong>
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
        {step===TIMING&&(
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
            <p className="caption">This clock starts after the Bitcoin and both deposits are secured. <HelpTip label="chat timer">{timerHelp}</HelpTip></p>
            {paymentSummary}
            {Array.from(groups.values()).some(g=>g.min<g.max)&&<details className="offer-adjustment" open={reviewEdit&&!editDescription.current||undefined}>
              <summary>Change timing</summary>
            {Array.from(groups,([key,group])=>group.min<group.max&&<DurationPicker key={key} label={group.methods.map(id=>paymentMethod(id)?.name??id).join(" · ")}
              hint={group.methods.includes("swift")?swift?.route:undefined}
              presets={[group.default]} min={group.min} max={group.max} step={3600} value={paymentSeconds.get(group.methods[0])!}
              onChange={seconds=>setSecondsByMethod(old=>({...old,...Object.fromEntries(group.methods.map(id=>[id,seconds]))}))}/>)}
            </details>}
            <details className="offer-adjustment" open={!!description||editDescription.current||undefined}>
              <summary>Instructions for the taker (optional)</summary>
            <Field label="Public instructions"
              hint={<>Public on your offer. Leave out private payment details. <span>{descriptionLength.toLocaleString("en-US")} / {CONTRACT_DESCRIPTION_LIMIT.toLocaleString("en-US")}</span></>}>
              <textarea ref={descriptionInput} rows={3} value={description}
                aria-invalid={!descriptionValid||undefined}
                onChange={event=>{setDescription(event.target.value);setValidation("");}} />
            </Field>
            </details>
          </>
        )}
        {(step===AMOUNT||step===TIMING||step===PAYMENT)&&policyError&&<Notice tone="caution">Could not load fees, limits or timing options. <Button onClick={()=>setPolicyRetry(n=>n+1)}>Try again</Button></Notice>}
        {step===REVIEW&&terms&&(
          <>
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
                <div><dt>Platform fee</dt><dd>{percentText(economics.makerFeeBps)}% of the trade amount</dd></div>
              </dl>
              {role==="seller"&&!range&&<label className="checkbox-field">
                <input type="checkbox" checked={!!terms.autoPairSellerMaxSats}
                  onChange={e=>setSaleReserve(e.target.checked?terms.principal:undefined)}/>
                <span>Set aside {sats(terms.principal)} sats and fund the sale automatically when matched. Your wallet must be unlocked.</span>
              </label>}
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
      {revision&&step===REVIEW&&policyError&&<Notice tone="caution">Could not load fees, limits or timing options. <Button onClick={()=>setPolicyRetry(n=>n+1)}>Try again</Button></Notice>}
      {revision&&rateError&&<Notice tone="caution">Couldn’t update the exchange rate. <Button onClick={()=>setRefresh(n=>n+1)}>Try again</Button></Notice>}
      {revision&&amountError&&!loading&&!rateError&&<Notice tone="caution">{amountError}</Notice>}
      {(validation||error)&&<Notice tone="caution">{validation||error}
        {revision&&error&&<Button disabled={creating||loading} onClick={()=>setRefresh(n=>n+1)}>Update rate</Button>}
      </Notice>}
    </form>
    {open&&!revision&&account&&presetStore&&<OfferPresets key={account} store={presetStore} visible={step===SIDE||step===REVIEW}
      methodsReady={!!methodOptions} draft={presetDraft} apply={applyPreset} onNew={step===SIDE?()=>goTo(AMOUNT):undefined}/>}
  </Dialog>
 );
}
