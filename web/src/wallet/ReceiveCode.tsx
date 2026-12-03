import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy } from "lucide-react";
import { Button, Notice } from "../ui/controls";

import { useNow } from "../ui/time";
import type { WalletState } from "./types";

export function DefaultReceiveCode({ark,bitcoin,receipt}:{
  ark:string;
  bitcoin?:string;
  receipt?:WalletState["lightning"];
}){
  const deadline=receipt?.expiresAt===undefined ? undefined : receipt.expiresAt*1000;
  const now=useNow(receipt?.phase==="waiting" ? 30000 : 0,deadline);
  if(receipt && (receipt.phase!=="waiting" || !receipt.invoice || !receipt.payAmount ||
      deadline===undefined || Math.max(now,Date.now())>=deadline))
    return <p role="status">This payment request is closed. Open Lightning to check the invoice.</p>;
  const params=new URLSearchParams({ark});
  if(receipt?.invoice && receipt.payAmount){
    params.set("lightning",receipt.invoice);
    params.set("amount",(receipt.payAmount/100000000).toFixed(8));
  }
  const code=bitcoin || receipt ? `bitcoin:${bitcoin??""}?${params}` : ark;
  return <>
    <p>{receipt ? `Request for ${receipt.payAmount} sats. Share with an Arkade${bitcoin?", Bitcoin":""} or Lightning wallet.`
      : bitcoin ? "Share this code with a Bitcoin or Arkade wallet." : "Share this address with an Arkade wallet."}</p>
    <ReceiveCode value={code}/>
  </>;
}

export function ReceiveCode({
  value,
  label = "address",
}: {
  value: string;
  label?: "address" | "invoice";
}) {
  const [copied, setCopied] = useState(""),
    [failed, setFailed] = useState(false);
  return (
    <div className="payment-code">
      <QRCodeSVG
        className="payment-qr"
        value={value}
        size={192}
        level="M"
        marginSize={4}
        role="img"
        aria-label={`Receive ${label} QR code`}
      />
      <code className="payment-address" data-receive-code tabIndex={0}>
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
          ? `${label === "invoice" ? "Invoice" : "Address"} copied`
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
