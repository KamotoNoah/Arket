import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy } from "lucide-react";
import { Button, Field, Notice } from "../ui/controls";

import { useNow } from "../ui/time";
import type { WalletState } from "./types";

export function DefaultReceiveCode({ark,bitcoin,lnurl,receipt,amount="",onAmount,onInvoice}:{
  ark:string;
  amount?:string;
  onInvoice?:()=>void;
  onAmount?:(value:string)=>void;
  bitcoin?:string;
  lnurl?:string;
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
  return <>
    <p className="receive-instruction">Scan or share to receive {active ? `${requested.toLocaleString()} sats` : "bitcoin"}.</p>
    {valid ? <ReceiveCode value={code} label="payment request"/> : <p role="status">Enter a positive whole amount in sats.</p>}
    {!active && onAmount && <details className="receive-amount"><summary>{amount ? `${amount} sats` : "Set an amount"}</summary>
      <Field label="Amount in sats (optional)"><input inputMode="numeric" placeholder="Sender chooses" value={amount} onChange={event=>onAmount(event.target.value)}/></Field>{requested>0 && valid && onInvoice && <Button onClick={onInvoice}>Include Lightning invoice</Button>}</details>}
  </>;
}

export function ReceiveCode({
  value,
  label = "address",
}: {
  value: string;
  label?: "address" | "invoice" | "LNURL" | "payment request";
}) {
  const [copied, setCopied] = useState(""),
    [failed, setFailed] = useState(false);
  return (
    <div className="payment-code">
      <div className="receive-symbol"><QRCodeSVG
        className="payment-qr"
        value={value}
        size={320}
        level="H"

        marginSize={4}
        role="img"
        aria-label={`Receive ${label} QR code`}
      /><span className="qr-fox" aria-hidden="true"><img src="/assets/brand/fox.svg" alt=""/></span></div>
      <code className="payment-address" data-receive-code title={value} tabIndex={0}>
        {value}
      </code>
      <Button
        onClick={async () => {
          setFailed(false);
          setCopied("");
          try {
            await navigator.clipboard.writeText(value);
            setCopied(value);
          } catch {
            setFailed(true);
          }
        }}
      >
        {copied === value ? (
          <Check aria-hidden="true" />
        ) : (
          <Copy aria-hidden="true" />
        )}
        {copied === value
          ? `${label[0].toUpperCase()+label.slice(1)} copied`
          : `Copy ${label}`}
      </Button>
      {failed && (
        <Notice tone="danger">
          Could not copy. Select the {label} above to copy it.
        </Notice>
      )}
    </div>
  );
}
