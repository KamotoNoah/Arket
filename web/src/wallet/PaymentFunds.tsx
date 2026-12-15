import { sats } from "../protocol";
import type { WalletState } from "./types";

// A comparison with the displayed balance, never a payment authorization.
// A quote includes fees. Until one exists we can only compare the principal.
export function PaymentFunds({state, amount, fee}: {
  state: WalletState;
  amount?: string;
  fee?: "unquoted" | "checking";
}) {
  if (!state.connected)
    return <p className="caption">Reconnect to check your available balance.</p>;
  if (state.marketRecoveryRequired || state.ordinaryCheckNeeded)
    return <p className="caption">Check the pending wallet activity on Home before paying.</p>;
  if (state.availableSats === undefined || state.discoveryRequired || state.inputBindingsKnown === false)
    return <p className="caption">Your available balance is still being checked.</p>;
  const difference = amount && /^[1-9][0-9]{0,15}$/.test(amount)
    ? BigInt(amount) - BigInt(state.availableSats) : 0n;
  return <div className="payment-funds" aria-live="polite" aria-atomic="true">
    <p>
      <span>{sats(state.availableSats)} sats available</span>
      {difference > 0n && <strong>
        {sats(String(difference))} {difference === 1n ? "sat" : "sats"} short{fee && " before fees"}
      </strong>}
    </p>
    {fee && <p><span>Fee</span><span>{fee === "checking" ? "Checking…" : "Shown at review"}</span></p>}
  </div>;
}
