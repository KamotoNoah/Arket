import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy } from "lucide-react";
import { Button, Notice } from "../ui/controls";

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
