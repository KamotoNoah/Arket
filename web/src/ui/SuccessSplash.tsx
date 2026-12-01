import { useEffect, useRef } from "react";
import { Check } from "lucide-react";

// One quiet celebration for a movement the wallet has actually observed. It is
// feedback, not a record: the Activity row remains the durable statement, and
// nothing here claims settlement the projection has not confirmed.
export type PaymentSplash = {
  id: string;
  direction: "in" | "out";
  amount: number;
  channel: string;
};

export function SuccessSplash({
  splash,
  onDone,
}: {
  splash: PaymentSplash;
  onDone: () => void;
}) {
  const dismiss = useRef(onDone);
  dismiss.current = onDone;
  // One timer per movement: a parent refresh must not postpone the dismissal.
  useEffect(() => {
    const close = () => dismiss.current();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const timer = setTimeout(close, 2600);
    window.addEventListener("keydown", escape);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", escape);
    };
  }, [splash.id]);
  return (
    <div className="splash-layer" onClick={onDone}>
      <div className="splash-card" role="status">
        <span className="splash-mark">
          <Check size={26} aria-hidden="true" />
        </span>
        <strong>
          {splash.direction === "in" ? "Payment received" : "Payment sent"}
        </strong>
        <span className="splash-amount">
          {splash.amount.toLocaleString("en-US")}{" "}
          <small>sats</small>
        </span>
        <small>{splash.channel}</small>
      </div>
    </div>
  );
}
