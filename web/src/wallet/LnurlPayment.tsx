import {useLayoutEffect,useRef,useState} from "react";
import {Button,Field} from "../ui/controls";
import {wallet} from "./client";
import type {paymentRanges} from "./lnurl-payer";
import {PaymentFunds} from "./PaymentFunds";
import type {WalletState} from "./types";

export type DirectPayment=Awaited<ReturnType<typeof wallet.reviewLnurlArk>>;

export function LnurlPayment({state,target,allowArk,onArk,onInvoice,disabled}:{
  state:WalletState;target:string;allowArk:boolean;disabled:boolean;
  onArk:(payment:DirectPayment)=>void;onInvoice:(invoice:string)=>void;
}){
  const worker=useRef<Worker|undefined>(undefined);
  const [ranges,setRanges]=useState<ReturnType<typeof paymentRanges>>(),[amount,setAmount]=useState("");
  const [rail,setRail]=useState<"ark"|"lightning">("lightning");
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const range=ranges?.[rail];
  useLayoutEffect(()=>()=>{worker.current?.terminate();worker.current=undefined;},[]);
  function submit(){
    if(busy||disabled)return;
    setBusy(true);setError("");
    try{
      const resolver=worker.current??=new Worker(new URL("./lnurl-payer.worker.ts",import.meta.url),{type:"module"});
      resolver.onmessage=async({data})=>{
        if(worker.current!==resolver)return;
        if(data.direct){
          try{
            const payment=await wallet.reviewLnurlArk(data.direct);
            if(worker.current===resolver)onArk(payment);
          }catch{setError("This Ark address or amount doesn’t match your wallet’s payment request.");}
        }else if(data.error)setError(data.error);
        else if(data.invoice)onInvoice(data.invoice);
        else{setRanges(data.ranges);setRail(data.ranges.ark?"ark":"lightning");}
        setBusy(false);
      };
      resolver.onerror=()=>{resolver.terminate();worker.current=undefined;setRanges(undefined);setBusy(false);setError("Could not open the Lightning address resolver.");};
      resolver.postMessage(range?{amount:Number(amount),rail}:{target,allowArk});
    }catch{setBusy(false);setError("Could not open the Lightning address resolver.");}
  }
  return <form className="form-stack" onSubmit={event=>{event.preventDefault();submit();}}>
    {ranges?.ark&&ranges.lightning&&<div className="payment-options" role="group" aria-label="Payment options">
      {(["ark","lightning"] as const).map(choice=><Button key={choice} aria-pressed={rail===choice} disabled={busy||disabled}
        onClick={()=>{setRail(choice);setError("");}}>{choice==="ark"?"Instant Ark":"Lightning"}</Button>)}
    </div>}
    {range&&<Field label="Amount in sats" hint={`${range.min}–${range.max} sats`}><input type="number" required min={range.min} max={range.max} step="1" readOnly={busy||disabled} value={amount} onChange={e=>setAmount(e.target.value)}/></Field>}
    {range&&<PaymentFunds state={state} amount={amount} fee={rail==="ark"?undefined:busy?"checking":"unquoted"}/>}
    {error&&<p role="alert">{error}</p>}
    <Button type="submit" variant="primary" disabled={busy||disabled}>{busy?"Checking…":!range?"Check Lightning address":rail==="ark"?"Review Ark payment":"Review Lightning payment"}</Button>
  </form>;
}
