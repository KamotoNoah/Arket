import {useEffect,useEffectEvent,useRef} from "react";
import {appVisible,desktopShell,installed} from "../installed";
import type {PaymentInput} from "./payment-input";

type Input={text?:string;error?:string};
type Route="send"|"receive";
const busy=()=>!!document.querySelector("dialog[open], :popover-open");

// A launch can happen before unlock, during a review, or in an already
// empty Send dialog. Never replace typed text, a quote or a saved payment.
export function usePaymentInput(session:string|undefined,ready:boolean,emptyRecipient:()=>boolean,
  present:(route:Route,input?:Input)=>void){
  const empty=useEffectEvent(emptyRecipient);
  const open=useEffectEvent(present);
  const available=useEffectEvent(()=>ready);
  const resume=useRef<()=>void>(undefined);
  useEffect(()=>{if(ready)resume.current?.();},[ready]);
  useEffect(()=>{
    if(!installed||!session)return;
    let current=true,reading=false,queued=true,retry=false;
    let pending:Input|undefined,expires=0;
    const drain=async()=>{
      if(!current||reading||!available()||!appVisible()||busy()&&!empty())return;
      if(pending&&Date.now()>=expires)pending=undefined;
      if(pending){const input=pending;pending=undefined;open("send",input);return;}
      if(!queued&&!retry)return;
      reading=true;queued=retry=false;expires=Date.now()+600_000;
      try{
        // A probe on unlock can race a native route change. Only an
        // actual request may open Send or show a decoding error.
        const input=await installed!.invoke<PaymentInput|null>("take_payment_request").catch(()=>{retry=true;return null;});
        if(!current||!input||!Object.keys(input).length)return;
        const {paymentInput}=await import("./payment-input");
        if(current)pending={text:await paymentInput(input)};
      }catch{pending={error:"Couldn’t read that request. Share one payment address, invoice or clear QR code."};}
      finally{
        reading=false;
        if(current&&(pending||queued))void drain();
      }
    };
    const arrive=()=>{queued=true;void drain();};
    const shortcut=(event:Event)=>{
      if(!desktopShell||!appVisible()||busy())return;
      if(event.type==="arket-receive")open("receive");
      else if(available())open("send");
    };
    // A transient network change must not discard a request that was
    // already taken from the host or cause an extra bridge read.
    resume.current=drain;
    window.addEventListener("arket-request-ready",arrive);
    window.addEventListener("arket-send",shortcut);
    window.addEventListener("arket-receive",shortcut);
    window.addEventListener("arket-visibility",drain);
    window.addEventListener("arket-wake",drain);
    window.addEventListener("focus",drain);
    document.addEventListener("visibilitychange",drain);
    document.addEventListener("close",drain,true);
    document.addEventListener("toggle",drain,true);
    // Strict-mode effect replay must not consume a one-time launch twice.
    queueMicrotask(()=>void drain());
    return ()=>{
      current=false;resume.current=undefined;pending=undefined;
      window.removeEventListener("arket-request-ready",arrive);
      window.removeEventListener("arket-send",shortcut);
      window.removeEventListener("arket-receive",shortcut);
      window.removeEventListener("arket-visibility",drain);
      window.removeEventListener("arket-wake",drain);
      window.removeEventListener("focus",drain);
      document.removeEventListener("visibilitychange",drain);
      document.removeEventListener("close",drain,true);
      document.removeEventListener("toggle",drain,true);
    };
  },[session]);
}
