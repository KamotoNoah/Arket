import {installed,mobileShell} from "../installed";
import {watchReceipts} from "./receive-observations";
import type {WalletActivity} from "./activity";
import {useEffect,useId,useRef,useState,type ReactNode} from "react";
import { QRCodeSVG } from "qrcode.react";
import { Check, ChevronDown, ChevronRight, Clock3, Copy, Maximize2, RefreshCw, Share2 } from "lucide-react";
import { Button, Dialog, Field, Notice } from "../ui/controls";
import { PaymentMark } from "../ui/SuccessSplash";
import { ActivityReceipt } from "./ActivityView";

import { useNow } from "../ui/time";
import { receivingFee, type WalletState } from "./types";

export const missingLightningQuote="Lightning fee unknown. You may receive less.";

export function DefaultReceiveCode({ark,bitcoin,lnurl,waitingForLightning,receipt,amount="",onAmount,onInvoice}:{
  ark:string;
  amount?:string;
  onInvoice?:()=>void;
  onAmount?:(value:string)=>void;
  bitcoin?:string;
  lnurl?:string;
  waitingForLightning?:boolean;
  receipt?:WalletState["lightning"];
}){
  const deadline=receipt?.expiresAt===undefined ? undefined : receipt.expiresAt*1000;
  const now=useNow(receipt?.phase==="waiting" ? 30000 : 0,deadline);
  const active=receipt?.phase==="waiting" && receipt.invoice && receipt.payAmount && deadline && Math.max(now,Date.now())<deadline ? receipt : undefined;
  const requested=active?.payAmount ?? Number(amount);
  const valid=!amount || (!!active || /^[1-9][0-9]*$/.test(amount)) && Number.isSafeInteger(requested) && requested<=2100000000000000;
  const params=new URLSearchParams({ark});
  const lightning=active?.invoice || (!requested && lnurl);
  if(lightning)params.set("lightning",lightning);
  if(requested && valid)params.set("amount",(requested/100000000).toFixed(8));
  const code=bitcoin || lightning || requested ? `bitcoin:${bitcoin??""}?${params}` : ark;
  const methods=bitcoin
    ? lightning ? "onchain, via Lightning or via Arkade" : "onchain or via Arkade"
    : lightning ? "via Lightning or via Arkade" : "via Arkade";
  const fee=active && receivingFee(active);
  const caption=requested
    ? <span><small>Requested amount</small><strong>{requested.toLocaleString()} <span>sats</span></strong>
        {active && <span>{fee===undefined ? missingLightningQuote :
          `Via Lightning you receive ${(requested-fee).toLocaleString()} sats ${fee===0?"with no receiving fee":`after a ${fee.toLocaleString()}-sat fee`}.`}</span>}
      </span>
    : `Scan or share to receive bitcoin ${methods}.`;
  return <>
    {waitingForLightning ? <p className="loading-status" role="status"><RefreshCw className="pending-icon" aria-hidden="true"/>Getting your Lightning QR code…</p>
      : valid ? <ReceiveCode value={code} label="payment request" caption={caption} level={lightning && !requested ? "Q" : "H"}/>
      : <p role="status">Enter a positive whole amount in sats.</p>}
    {!active && onAmount && <details className="receive-amount"><summary>{amount ? `${amount} sats` : "Set an amount"}<ChevronDown aria-hidden="true"/></summary>
      <Field label="Amount in sats (optional)"><input inputMode="numeric" placeholder="Sender chooses" value={amount} onChange={event=>onAmount(event.target.value)}/></Field>{requested>0 && valid && onInvoice && <Button onClick={onInvoice}>Include Lightning invoice</Button>}</details>}
  </>;
}

export function ReceiveCode({
  value,
  label = "address",
  variant = "primary",
  caption,
  level = "H",
}: {
  value: string;
  label?: "address" | "invoice" | "LNURL" | "payment request";
  variant?: "primary" | "secondary";
  caption?: ReactNode;
  // Q keeps the combined LNURL request legible at phone widths with the fox.
  level?: "H" | "Q";
}) {
  const [copied, setCopied] = useState(""),
    [failed, setFailed] = useState(false);
  const [shareError,setShareError]=useState(false);
  const [expanded,setExpanded]=useState(false);
  const instruction=useId();
  const canShare=mobileShell||typeof navigator.share==="function"&&(!navigator.canShare||navigator.canShare({text:value}));
  async function copy(){
    setFailed(false);
    setCopied("");
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
    } catch {
      setFailed(true);
    }
  }
  async function share(){
    setShareError(false);
    try{
      if(mobileShell)await installed!.invoke("share_payment_request",{text:value});
      else await navigator.share({text:value});
    }catch(error){if(!(error instanceof DOMException&&error.name==="AbortError"))setShareError(true);}
  }
  const symbol=<>
    <span className="receive-plate">
      <QRCodeSVG className="payment-qr" value={value} size={320} level={level} marginSize={4}
        role="img" aria-label={`Receive ${label} QR code`}/>
      <span className="qr-fox" aria-hidden="true"><img src="/assets/brand/fox.svg" alt=""/></span>
    </span>
    {caption && <span className="receive-instruction" id={instruction}>
      {caption}
      {canShare && <Share2 size={17} aria-hidden="true"/>}
    </span>}
  </>;
  return (
    <div className="payment-code">
      {canShare
        ? <button type="button" className="receive-symbol" aria-label={`Share ${label}`} title={`Share ${label}`}
            aria-describedby={caption?instruction:undefined} onClick={share}>{symbol}</button>
        : <div className="receive-symbol">{symbol}</div>}
      <code className="payment-address" data-receive-code title={value} tabIndex={0}>
        {value}
      </code>
      <div className="receive-actions">
        <Button variant={variant} aria-live="polite" data-copied={copied===value} onClick={copy}>
          {copied===value ? <Check aria-hidden="true"/> : <Copy aria-hidden="true"/>}
          {copied===value ? `${label[0].toUpperCase()+label.slice(1)} copied` : `Copy ${label}`}
        </Button>
        <Button className="icon-button" aria-label="Enlarge QR code" title="Enlarge QR code"
          aria-haspopup="dialog" onClick={()=>setExpanded(true)}>
          <Maximize2 size={18} aria-hidden="true"/>
        </Button>
      </div>
      {expanded && <Dialog open title="Receive QR code" onClose={()=>setExpanded(false)}>
        <QRCodeSVG className="receive-large-qr" value={value} size={560} level="H" marginSize={4}
          role="img" aria-label={`Receive ${label} QR code`}/>
      </Dialog>}
      {shareError&&<p role="status">Sharing is unavailable. Use Copy instead.</p>}
      {failed && (
        <Notice tone="danger">
          Could not copy. Select the {label} above to copy it.
        </Notice>
      )}
    </div>
  );
}

export function ReceiveFeedback({state,displayedInvoice}:{state:WalletState;displayedInvoice?:string}){
  const [rows,setRows]=useState<WalletActivity[]>([]);
  const [receipt,setReceipt]=useState<WalletActivity>();
  const initialConversion=useRef(state.conversion?.phase==="completed"?state.conversion.id:undefined);
  useEffect(()=>watchReceipts((account,fresh)=>{
    if(account!==state.accountID)return false;
    const incoming=fresh.filter(row=>row.direction==="in");
    if(!incoming.length)return false;
    setRows(old=>[...incoming.filter(row=>!old.some(previous=>previous.id===row.id)),...old]);
    return true;
  }),[state.accountID]);
  const conversion=state.conversion;
  return <>
    <div className="receive-feedback" aria-live="polite">
      {rows.map(row=>row.lightningReceiptID && row.lightningReceiptID===displayedInvoice ? null :
        <div className="receive-credit" key={row.id}>
          <PaymentMark/>
          <p><strong>{row.amount.toLocaleString("en-US")} sats</strong>{" "}
            <span>received via {row.kind==="Ark transfer"?"Ark":"Lightning"}.</span>
          </p>
          <Button variant="quiet" onClick={()=>setReceipt(row)}>
            View receipt <ChevronRight aria-hidden="true"/>
          </Button>
        </div>)}
      {state.receiving?.deposits?.map(coin=><p className="receive-deposit" key={coin.outpoint}>
        <Clock3 aria-hidden="true"/><span>{coin.value.toLocaleString()} sats detected on Bitcoin · {coin.confirmed?"confirmed, awaiting conversion":"waiting for confirmation"}</span>
      </p>)}
      {conversion?.phase==="completed"&&conversion.id!==initialConversion.current&&conversion.review&&
        <div className="receive-credit"><PaymentMark/><p>{Number(conversion.review.net).toLocaleString()} sats converted into Ark.</p></div>}
    </div>
    {receipt&&<ActivityReceipt row={receipt} onClose={()=>setReceipt(undefined)}/>}
  </>;
}
