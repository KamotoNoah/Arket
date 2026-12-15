import { useEffect, useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
import { Button } from "./controls";

export type PaymentSplash = {
  id: string;
  direction: "in" | "out";
  amount: number;
  channel: string;
};

export function PaymentMark() {
  return (
    <svg className="payment-mark" viewBox="0 0 64 64" aria-hidden="true">
      <circle cx="32" cy="32" r="31" fill="var(--positive-bg)" />
      <g stroke="currentColor" strokeLinecap="round" fill="none">
        <circle cx="32" cy="32" r="25" opacity=".35" strokeWidth="1.5" />
        <path d="M20 32.5 28.5 41 45 23.5" pathLength="1" strokeWidth="4" strokeLinejoin="round" />
      </g>
    </svg>
  );
}

// Feedback is transient. Only an explicit request opens the saved receipt.
export function SuccessSplash({
  splash,
  hideAmount,
  onDone,
  onReceipt,
}: {
  splash: PaymentSplash;
  hideAmount?: boolean;
  onDone: () => void;
  onReceipt?: () => void;
}) {
  const dismiss = useRef(onDone);
  dismiss.current = onDone;
  const [focused, setFocused] = useState(false);
  const incoming = splash.direction === "in";
  useEffect(() => {
    const close = () => dismiss.current();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const timer = focused ? undefined : setTimeout(close, incoming ? 4200 : 2600);
    window.addEventListener("keydown", escape);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", escape);
    };
  }, [splash.id, focused, incoming]);
  return (
    <div className="splash-layer" onClick={onDone}>
      <div className="splash-card" onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
        <div className="splash-result" role="status" aria-atomic="true">
          <PaymentMark />
          <strong>{incoming ? "Payment received" : "Payment sent"}</strong>
          <span className="splash-amount">
            {hideAmount ? "•••••" : (incoming ? "+" : "") + splash.amount.toLocaleString("en-US")}{" "}
            <small>sats</small>
          </span>
          <span className="splash-channel">via {splash.channel}</span>
        </div>
        {incoming && onReceipt && <>
          <Button className="splash-receipt" onClick={event => {
            event.stopPropagation();
            onReceipt();
          }}>
            View receipt <ChevronRight aria-hidden="true"/>
          </Button>
          <Button variant="quiet" className="icon-button splash-close" aria-label="Dismiss payment confirmation">
            <X aria-hidden="true"/>
          </Button>
        </>}
      </div>
    </div>
  );
}
