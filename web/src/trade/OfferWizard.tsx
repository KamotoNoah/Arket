import {useEffect,useLayoutEffect,useMemo,useRef,useState,useId,type KeyboardEvent} from "react";
import {fetchWindowPolicies,type WindowPolicy} from "./client";
import {formatWindow} from "../ui/time";
import {ArrowDownLeft, ArrowUpRight, ArrowLeft, ArrowRight, Check, Coins, ChevronDown, Search} from "lucide-react";
import {Button,Dialog,Field,HelpTip,Notice} from "../ui/controls";
import {Persona,freshPersonaAppearance} from "../ui/Persona";
import {feedbackCue} from "../ui/feedback";
import {fiat,sats} from "../protocol";
import {depositSats,MIN_PRINCIPAL} from "./terms";
import {DEFAULT_FUNDING_WINDOW,FUNDING_WINDOW_STEP,MAX_FUNDING_WINDOW,MIN_FUNDING_WINDOW,MIN_WINDOW} from "./terms";
import {currencies,currencyInfo,currencyName,currencyMinor,paymentMethods,paymentMethod,fiatForSats,satsForFiat,parsePremium,premiumLabel,premiumPercent,adjustedRate,type ExchangeRate,type OfferTerms} from "./catalog";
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
export function DurationPicker({label,help,min,max,step,value,onChange,presets,format=formatWindow}:{label:string;help:string;min:number;max:number;step:number;value:number;onChange:(n:number)=>void;presets:number[];format?:(n:number)=>string}){
 return <fieldset className="duration-picker"><legend>{label} <HelpTip label={label.toLowerCase()}>{help}</HelpTip></legend>
  <div className="duration-value"><Button aria-label={`Shorter ${label.toLowerCase()}`} disabled={value<=min} onClick={()=>onChange(Math.max(min,value-step))}>−</Button><output>{format(value)}</output><Button aria-label={`Longer ${label.toLowerCase()}`} disabled={value>=max} onClick={()=>onChange(Math.min(max,value+step))}>+</Button></div>
  <input type="range" aria-label={label} min={min} max={max} step={step} value={value} aria-valuetext={format(value)} onChange={event=>onChange(Number(event.target.value))}/>
  <div className="duration-presets">{[...new Set([min,...presets,max])].filter(n=>n>=min&&n<=max).map(n=><Button key={n} variant="quiet" aria-pressed={n===value} onClick={()=>onChange(n)}>{format(n)}</Button>)}</div>
 </fieldset>;
}
const formatPercent=(n:number)=>`${n>0?"+":""}${Number.isInteger(n)?n:n.toFixed(1)}%`;
function MethodPicker({value,onChange}:{value:string[];onChange:(next:string[])=>void}) {
 const [open,setOpen]=useState(false),[query,setQuery]=useState("");
 const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),searchBox=useRef<HTMLInputElement>(null),listID=useId();
 const filtered=useMemo(()=>{const q=query.trim().toLowerCase();return q?paymentMethods.filter(item=>item.name.toLowerCase().includes(q)||item.id.includes(q)):paymentMethods;},[query]);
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
 function close(){setOpen(false);trigger.current?.focus();}
 function keyDown(event:KeyboardEvent<HTMLDivElement>){
   if(event.key==="Escape"&&open){event.preventDefault();close();return;}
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
   <button type="button" className="method-trigger" ref={trigger} aria-haspopup="listbox" aria-expanded={open} aria-controls={listID} aria-label="Payment methods" onClick={()=>setOpen(current=>!current)}>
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
           onClick={()=>{onChange(active?value.filter(id=>id!==item.id):[...value,item.id]);feedbackCue("selection");}}>
           <MethodAsset id={item.id}/><span className="method-name">{item.name}</span>{active&&<Check className="method-check" aria-hidden="true"/>}
         </button>
       </li>})}
       {!filtered.length&&<li className="method-empty">No payment method matches “{query}”.</li>}
     </ul>
   </div>}
 </div>;
}
const steps=["Side","Payment","Amount","Timer","Review","Persona"];
export function OfferWizard({open,onClose,account,onCreate,onPrepare,creating,error,presetStore,listingLimit}:{listingLimit?:(deposit:number,window:number)=>Promise<number|undefined>;open:boolean;onClose:()=>void;account?:string;onCreate:(terms:OfferTerms)=>Promise<void>;onPrepare?:()=>Promise<void>;creating:boolean;error:string;presetStore?:(values?:OfferPreset[])=>Promise<OfferPreset[]>}) {
 const formID=useId();
 const [step,setStep]=useState(0),[reviewEdit,setReviewEdit]=useState(false),[role,setRole]=useState<"buyer"|"seller">("buyer"),[appearance,setAppearance]=useState(freshPersonaAppearance);
 useEffect(()=>{if(open&&step>=4)void onPrepare?.().catch(()=>{});},[open,step>=4,account,onPrepare]);
 const [currency,setCurrency]=useState("USD"),[methods,setMethods]=useState<string[]>([]),[range,setRange]=useState(false),[minimum,setMinimum]=useState(""),[maximum,setMaximum]=useState("");
 const [premium,setPremium]=useState("0");
 const [publicDuration,setPublicDuration]=useState(86400);
 const [fundingWindow,setFundingWindow]=useState(DEFAULT_FUNDING_WINDOW);
 const [window,setWindow]=useState<number|undefined>(undefined);
 const [methodOptions,setMethodOptions]=useState<WindowPolicy[]|undefined>(undefined);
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
 const options=methods.map(id=>methodOptions?.find(option=>option.class===paymentMethod(id)?.class));
 const windowPolicy=options.length&&options.every(Boolean)?{ceil:Math.min(...options.map(p=>p!.ceil)),default:Math.min(Math.min(...options.map(p=>p!.ceil)),Math.max(...options.map(p=>p!.default)))}:undefined;
 const [rate,setRate]=useState<ExchangeRate>(),[rateError,setRateError]=useState(""),[loading,setLoading]=useState(false),[refresh,setRefresh]=useState(0),[validation,setValidation]=useState("");
 const rateRefresh=useRef(-1);
 const heading=useRef<HTMLHeadingElement>(null),moved=useRef(false);
 useLayoutEffect(()=>{if(moved.current){heading.current?.focus({preventScroll:true});heading.current?.scrollIntoView({block:"nearest",behavior:"instant"});moved.current=false;}},[step]);
 useEffect(()=>{
   if(!open||step<1||step>=4)return;
   if(rate?.currency===currency&&Date.now()-Date.parse(rate.as_of)<=15*60000&&Date.parse(rate.as_of)<=Date.now()+120000&&refresh===rateRefresh.current)return;
   const abort=new AbortController();setLoading(true);setRateError("");
   fetchRate(currency,abort.signal).then(value=>{if(abort.signal.aborted)return;setRate(value);rateRefresh.current=refresh;setMinimum(current=>current||fiatForSats("100000",value));setMaximum(current=>current||fiatForSats("100000",value));}).catch(e=>{if(!abort.signal.aborted)setRateError(e.message);}).finally(()=>{if(!abort.signal.aborted)setLoading(false);});
   return ()=>abort.abort();
 // Moving between payment/amount/timer preserves one observation; Review freezes it.
 },[open,currency,refresh,step>=1&&step<4]);
 let terms:OfferTerms|undefined,amountError="",premiumBps=0;
 try { premiumBps=parsePremium(premium);
   if(!methods.length)throw new Error("Choose at least one payment method.");
   if(!rate||rate.currency!==currency)throw new Error("Choose a currency and load its live rate.");
   const min=currencyMinor(minimum,currency),max=currencyMinor(range?maximum:minimum,currency);
   if(BigInt(min)>BigInt(max))throw new Error("The minimum must not exceed the maximum.");
   const minSats=satsForFiat(min,rate,premiumBps),maxSats=satsForFiat(max,rate,premiumBps);
   if(BigInt(minSats)<MIN_PRINCIPAL||BigInt(maxSats)>5000000n)throw new Error("For this beta, choose an amount worth 22,000–5,000,000 sats at your offer price.");
   terms={role,minimum:minSats,principal:maxSats,minimumFiat:min,fiat:max,currency,paymentMethod:methods[0],paymentMethods:methods,publicDuration,appearance,rate,premiumBps,
     window:window??windowPolicy?.default,fundingWindow};
 } catch(e){amountError=e instanceof Error?e.message:"Check your amount.";}
 function goTo(next:number){setValidation("");moved.current=true;setStep(next);feedbackCue("selection");}
 const selectedWindow=window??windowPolicy?.default;
 const deposit=terms?Number(depositSats(BigInt(terms.principal))):undefined;
 const [limit,setLimit]=useState<number>();
 useEffect(()=>{
   let active=true;
   setLimit(undefined);
   if(open && step===3 && deposit && selectedWindow && listingLimit)
     void listingLimit(deposit,selectedWindow+fundingWindow).then(result=>{if(active)setLimit(result);}).catch(()=>{});
   return ()=>{active=false;};
 },[open,step,deposit,selectedWindow,fundingWindow,listingLimit,account]);
 const windowValid=selectedWindow!==undefined&&Number.isInteger(selectedWindow/3600)&&selectedWindow>=MIN_WINDOW&&selectedWindow<=(windowPolicy?.ceil??0);
 function edit(next:number){setReviewEdit(true);goTo(next);}
 function next(){
   if(step===1&&!methods.length){setValidation("Choose at least one payment method.");return;}
   if(step>=3&&!windowValid){setValidation("Choose a chat timer within the available hours.");return;}
   if(step===2&&!terms){setValidation(amountError);return;}
   if(reviewEdit&&terms&&windowValid){setReviewEdit(false);goTo(4);}
   else goTo(step+1);
 }
 function applyPreset(value:OfferPreset){
   const premiumValue=value.premiumBps/100;
   if(premiumValue<-10||premiumValue>50)throw new Error("This template's premium is outside the available range. Choose current terms.");
   const policies=value.methods.map(id=>methodOptions?.find(option=>option.class===paymentMethod(id)?.class));
   if(policies.some(p=>!p||value.window>p.ceil))throw new Error("This template's chat timer is no longer available. Choose current terms.");
   previousMethod.current=value.methods.join(",");
   setRole(value.role);setCurrency(value.currency);setMethods(value.methods);setPublicDuration(value.publicDuration);
   setRange(value.range);setMinimum(value.minimum);setMaximum(value.maximum);setPremium(String(premiumValue));setWindow(value.window);
   setFundingWindow(value.fundingWindow??DEFAULT_FUNDING_WINDOW);
   if(rate?.currency!==value.currency)setRate(undefined);
   setAppearance(freshPersonaAppearance());setReviewEdit(false);goTo(0);
 }
 const presetDraft=step===4&&terms&&windowValid&&selectedWindow!==undefined
   ?{role,currency,methods,publicDuration,range,minimum,maximum,premiumBps,window:selectedWindow,fundingWindow}
   :undefined;
 const side=role==="buyer"?"Buy":"Sell";
 return (
  <Dialog
    open={open}
    onClose={onClose}
    title="Create an offer"
    description={
      step>=4&&terms
        ? `Next, review your ${sats(String(depositSats(BigInt(terms.principal))))}-sat deposit. Nothing is locked yet.`
        : "Choose your terms. Locking your deposit comes next."
    }
    footer={
      <div className="offer-wizard-actions">
        {step>0&&(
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
            (step===1&&(!rate||loading||!!rateError||!methods.length)) ||
            (step>=4&&(!terms||!windowValid)) ||
            (step===3&&!windowValid)
          }
        >
          {step===5?(creating?"Preparing your offer…":"Create offer draft"):step===4?"Confirm offer terms":reviewEdit?"Review changes":"Continue"}
          {step<4&&<ArrowRight aria-hidden="true"/>}
        </Button>
      </div>
    }
  >
    {open&&account&&presetStore&&<OfferPresets key={account} store={presetStore} visible={step===0||step===4}
      methodsReady={!!methodOptions} draft={presetDraft} apply={applyPreset}/>}
    <form
      id={formID}
      className="offer-wizard"
      onSubmit={event=>{
        event.preventDefault();
        if(step<5)next();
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
              onClick={()=>step>=4&&i<4?edit(i):goTo(i)}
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
        aria-label={["Offer side","Offer payment","Offer amount","Offer timer","Offer review","Offer persona"][step]}
      >
        <h3 id="offer-step-heading" ref={heading} tabIndex={-1}>
          {["What would you like to do?","Choose your currency and payment method","How much would you like to trade?","Set your timers","Review your offer","Your persona for this trade"][step]}
        </h3>
        {step===0&&(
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
        {step===1&&(
          <>
            <div className="currency-select">
              <CurrencyAsset code={currency}/>
              <Field label="Currency">
                <select value={currency} onChange={event=>{setCurrency(event.target.value);setMinimum("");setMaximum("");setRate(undefined);setValidation("");}}>
                  {currencies.map(c=><option key={c.code} value={c.code}>{c.code} · {currencyName(c.code)}</option>)}
                </select>
              </Field>
            </div>
            <MethodPicker value={methods} onChange={next=>{setMethods(next);setValidation("");}}/>
            <p className="caption">Choose up to eight. The taker selects one before accepting.</p>
          </>
        )}
        {step===2&&(
          <>
            <div className="offer-amount-mode" role="group" aria-label="Amount type">
              <Button aria-pressed={!range} onClick={()=>setRange(false)}>Fixed amount</Button>
              <Button aria-pressed={range} onClick={()=>setRange(true)}>Amount range</Button>
            </div>
            <div className={range?"offer-range-fields":""}>
              <Field label={`${range?"Minimum amount":"Amount"} (${currency})`}>
                <input inputMode={currencyInfo(currency)?.decimals?"decimal":"numeric"} value={minimum} onChange={event=>{setMinimum(event.target.value);setValidation("");}} autoComplete="off"/>
              </Field>
              {range&&(
                <Field label={`Maximum amount (${currency})`}>
                  <input inputMode="decimal" value={maximum} onChange={event=>{setMaximum(event.target.value);setValidation("");}} autoComplete="off"/>
                </Field>
              )}
            </div>
            <DurationPicker label="Premium" help="Positive is above the market price of Bitcoin. Negative is below. Platform fees are separate." min={-10} max={50} step={0.5} value={Number(premium)||0} onChange={value=>{setPremium(String(value));setValidation("");}} presets={[0,5,10,20]} format={formatPercent}/>
            {terms&&<p className="offer-estimate">≈ {sats(terms.minimum)}{terms.minimum!==terms.principal?`–${sats(terms.principal)}`:""} <small>sats</small></p>}
            <p className="caption">The currency amount stays fixed. The Bitcoin amount and the other trader's 5% deposit are set when they accept.</p>
          </>
        )}
        {(step===1||step===2)&&(
          <div className="offer-rate" aria-live="polite">
            <div>
              {loading?(
                <span className="loading-status">Getting the live rate…</span>
              ):rateError?(
                <span>{rateError}</span>
              ):rate?.currency===currency?(
                <>
                  <strong>1 BTC = {Number(adjustedRate(rate,step===2?premiumBps:0)).toLocaleString("en-US",{maximumFractionDigits:8})} {currency}</strong>
                  <small>{step===2?premiumLabel(premiumBps):"Market price"} · Yadio</small>
                </>
              ):null}
            </div>
            <Button variant="quiet" disabled={loading} onClick={()=>setRefresh(n=>n+1)}>
              {rateError?"Try again":"Update rate"}
            </Button>
          </div>
        )}
        {step===3&&(
          <>
            <DurationPicker label="Public timer" help="Starts when your funded offer is published. It stops new matches when it ends, including while paused. Your deposit stays locked until you close the offer and return it." min={600} max={86400} step={60} value={publicDuration} onChange={setPublicDuration} presets={[3600,10800,21600,43200]}/>
            {limit!==undefined && publicDuration>limit && <p role="status">{limit>=600?
              <>Your available deposit covers up to {limit/60} minutes. <Button variant="quiet" onClick={()=>setPublicDuration(limit)}>Use {limit/60} minutes</Button></>:
              "Your available funds cannot cover the minimum listing and payment window. You can save a draft and fund it later."}</p>}
            <DurationPicker label="Funding window" help={fundingHelp} min={MIN_FUNDING_WINDOW} max={MAX_FUNDING_WINDOW} step={FUNDING_WINDOW_STEP} value={fundingWindow} onChange={setFundingWindow} presets={[DEFAULT_FUNDING_WINDOW,10800,21600]}/>
            {windowPolicy&&selectedWindow!==undefined?(
              <DurationPicker label="Chat timer" help={timerHelp} min={MIN_WINDOW} max={windowPolicy.ceil} step={3600} value={selectedWindow} onChange={setWindow} presets={[21600,43200,86400]}/>
            ):policyError?(
              <Notice tone="caution">Could not load timer options. <Button onClick={()=>setPolicyRetry(n=>n+1)}>Try again</Button></Notice>
            ):(
              <p role="status">Getting timer options…</p>
            )}
          </>
        )}
        {step===4&&terms&&(
          <>
            <div className="offer-review-item">
              <div className="offer-review-amount">
                <span>{side} Bitcoin for</span>
                <strong>{fiat(terms.minimumFiat,currency)}{terms.minimumFiat!==terms.fiat?`–${fiat(terms.fiat,currency)}`:""} <small>{currency}</small></strong>
              </div>
              <Button variant="quiet" aria-label="Change amount" onClick={()=>edit(2)}>Change</Button>
            </div>
            <div className="offer-review-item">
              <span>Public timer: {formatWindow(publicDuration)}</span>
              <Button variant="quiet" aria-label="Change public timer" onClick={()=>edit(3)}>Change</Button>
            </div>
            <div className="offer-review-item">
              <span className="help-label">Funding window · {formatWindow(fundingWindow)}<HelpTip label="funding window">{fundingHelp}</HelpTip></span>
              <Button variant="quiet" aria-label="Change funding window" onClick={()=>edit(3)}>Change</Button>
            </div>
            {terms.window&&(
              <div className="offer-review-item">
                <span className="help-label">Chat timer: {formatWindow(terms.window)}<HelpTip label="chat timer">{timerHelp}</HelpTip></span>
                <Button variant="quiet" aria-label="Change timer" onClick={()=>edit(3)}>Change</Button>
              </div>
            )}
            <div className="offer-review-item">
              <div className="offer-review-method">
                <CurrencyAsset code={currency}/>
                <span>{currencyName(currency)}</span>
                {methods.map(id=><span className="payment-method-label" key={id}><MethodAsset id={id}/>{paymentMethod(id)?.name}</span>)}
              </div>
              <Button variant="quiet" aria-label="Change payment" onClick={()=>edit(1)}>Change</Button>
            </div>
            <dl className="value-list">
              <div><dt>Premium</dt><dd>{premiumPercent(terms.premiumBps)}</dd></div>
              <div><dt>Platform fee</dt><dd>0.5% of the trade amount</dd></div>
            </dl>
          </>
        )}
        {step===5&&terms&&(
          <section className="offer-persona-choice" aria-label="Your name and picture for this offer">
            <Persona publicKey={account??appearance} appearance={appearance} size={96}/>
            <div className="offer-persona-copy">
              <p className="caption">Each trade has his own pseudonymous persona.</p>
              <Button variant="quiet" disabled={creating} onClick={()=>{setAppearance(freshPersonaAppearance());feedbackCue("selection");}}>Change persona</Button>
            </div>
          </section>
        )}
      </section>
      {(validation||error)&&<Notice tone="caution">{validation||error}</Notice>}
    </form>
  </Dialog>
 );
}
