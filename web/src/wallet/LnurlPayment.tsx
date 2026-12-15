import {useEffect,useRef,useState} from "react";
import {Button,Field} from "../ui/controls";
import {PaymentFunds} from "./PaymentFunds";
import type {WalletState} from "./types";

export function LnurlPayment({state,target,onInvoice,disabled}:{state:WalletState;target:string;onInvoice:(invoice:string)=>void;disabled:boolean}){
  const worker=useRef<Worker|undefined>(undefined);
  const [range,setRange]=useState<{min:number;max:number}>(),[amount,setAmount]=useState("");
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  useEffect(()=>()=>worker.current?.terminate(),[]);
  function submit(){
    setBusy(true);setError("");
    try{
      if(!worker.current)worker.current=new Worker(new URL("./lnurl-payer.worker.ts",import.meta.url),{type:"module"});
      worker.current.onmessage=({data})=>{
        setBusy(false);
        if(data.error)setError(data.error);
        else if(data.invoice)onInvoice(data.invoice);
        else setRange(data);
      };
      worker.current.onerror=()=>{worker.current?.terminate();worker.current=undefined;setRange(undefined);setBusy(false);setError("Could not open the Lightning address resolver.");};
      worker.current.postMessage(range?{amount:Number(amount)}:{target});
    }catch{setBusy(false);setError("Could not open the Lightning address resolver.");}
  }
  return <form className="form-stack" onSubmit={event=>{event.preventDefault();submit();}}>
    {range&&<Field label="Amount in sats" hint={`${range.min}–${range.max} sats`}><input type="number" required min={range.min} max={range.max} step="1" value={amount} onChange={e=>setAmount(e.target.value)}/></Field>}
    {range&&<PaymentFunds state={state} amount={amount} fee={busy ? "checking" : "unquoted"}/>}
    {error&&<p role="alert">{error}</p>}
    <Button type="submit" variant="primary" disabled={busy||disabled}>{busy?"Checking…":range?"Review Lightning payment":"Check Lightning address"}</Button>
  </form>;
}
