import {memo,type ReactNode} from "react";
import {Button,Dialog,Disclosure} from "../ui/controls";
import {ArrowDownLeft,ArrowUpRight,RefreshCw,LockKeyhole,Clock3} from "lucide-react";
import {sats} from "../protocol";
import type {WalletActivity as Entry} from "./activity";

export type Confirmation = { id: string; pending: boolean; error?: string };
const status: Record<Entry["status"], string> = {
  prepared: "Saved. Not confirmed yet.",
  submitted: "Sent for processing. Waiting for confirmation.",
  observed: "Payment complete in Ark",
  completed: "Completed",
  waiting: "Awaiting payment",
  expired: "Expired",
  cancelled: "Cancelled",
  refunded: "Refunded",
  broadcast: "Broadcast on Bitcoin",
  confirmed: "Confirmed on Bitcoin",
};
function activityStatus(row: Entry) {
  if(row.tradeStatus)return row.tradeStatus;
  return row.status === "waiting" && row.kind === "Lightning send"
    ? "Funds sent. Waiting for Lightning confirmation."
    : row.kind === "Ark renewal" && ["observed","completed"].includes(row.status)
      ? "Renewal complete"
    : row.kind === "Bitcoin withdrawal" && row.status === "observed"
      ? "Ark withdrawal complete. Bitcoin confirmation pending."
      : status[row.status];
}
// Wallet state/progress updates keep this list mounted. Unchanged presentation
// rows retain identity at the merge above, so React need not format/reconcile a
// thousand hidden rows during chat or a financial effect.
export const ActivityRow = memo(function ActivityRow({
  row,
  confirmation,
  openWallet,
  onMovementReceipt,
  selected,
  children,
  checkBitcoin,
}: {
  row: Entry;
  confirmation?: Confirmation;
  openWallet: (row:Entry) => void;
  onMovementReceipt: (id:string) => void;
  selected: boolean;
  children?:ReactNode;
  checkBitcoin?: (id: string) => Promise<void>;
}) {
  const pendingTrade = row.kind==="Trade" && row.net===undefined;
  const title = row.kind === "Trade lock" ? `Locked for trade ${row.tradeID!.slice(-6)}`
    : row.kind === "Trade" ? `Trade ${row.tradeID!.slice(-6)}` : row.kind;
  const sign = !row.net ? "" : row.net > 0 ? "+" : "−";
  const direction = pendingTrade ? "pending" : row.kind === "Trade lock" ? "locked"
    : row.kind === "Ark renewal" ? "renewal" : row.direction;
  const label = direction === "locked" ? "Locked" : row.net === 0 ? "No net change"
    : direction === "renewal" ? "Renewal" : direction === "in" ? "Incoming" : "Outgoing";
  const Direction =
    pendingTrade ? Clock3 : direction === "locked" ? LockKeyhole : direction === "renewal"
      ? RefreshCw
      : row.direction === "in"
        ? ArrowDownLeft
        : ArrowUpRight;
  return (
    <article
      className="payment-history-row"
      data-wallet-activity-id={row.id}
      data-status={row.status}
      data-direction={direction}
    >
      <Direction aria-hidden="true" />
      <div className="payment-history-detail">
        <strong className="payment-history-title">
          <span>{title}</span>
          <span className="sr-only"> · </span>
          <span>{pendingTrade ? "Pending" : `${sign}${sats(String(row.amount))} sats`}</span>
        </strong>
        <small className="payment-history-meta">
          {row.createdAt !== undefined && (
            <time dateTime={new Date(row.createdAt).toISOString()}>
              {new Date(row.createdAt).toLocaleString()}
            </time>
          )}
          {!pendingTrade && <span className="status-label">{label}</span>}
        </small>
        <div className="payment-history-info">
          <small>
            {activityStatus(row)}
            {row.backupPending
              ? ["completed", "observed", "broadcast", "confirmed"].includes(
                  row.status,
                )
                ? " · completion backup pending"
                : " · backup pending"
              : ""}
          </small>
          {row.fee !== undefined && (
            <small>{row.kind==="Bitcoin withdrawal"?"Fee":"Quoted fee"}: {sats(String(row.fee))} sats{row.kind==="Bitcoin withdrawal"?` · Total ${sats(String(row.amount+row.fee))} sats`:""}</small>
          )}
          {row.refundedAmount !== undefined && (
            <small>Returned: {sats(String(row.refundedAmount))} sats</small>
          )}
          {row.txid && (row.lightningReceiptID || ["prepared", "submitted"].includes(row.status)) && (
            <span className="payment-reference" title={row.txid}>
              {row.kind === "Bitcoin withdrawal" ? "Bitcoin" : "Ark"} transaction{" "}
              {row.txid}
            </span>
          )}
        </div>
        <div className="payment-history-actions">
          {checkBitcoin && row.kind === "Bitcoin withdrawal" &&
            (row.nativeIntent||["observed", "broadcast", "confirmed"].includes(row.status)) && (
                <Button
                  variant="quiet"
                  disabled={confirmation?.id === row.id && confirmation.pending}
                  onClick={() => void checkBitcoin(row.id)}
                >
                  {confirmation?.id === row.id && confirmation.pending
                    ? "Checking Bitcoin confirmation…"
                    : "Check Bitcoin confirmation"}
                </Button>
            )}
          {confirmation?.id === row.id && confirmation.error && (
            <small role="status">{confirmation.error}</small>
          )}
          {row.tradeID ? (<Button variant="quiet" onClick={()=>openWallet(row)}>Open trade</Button>) : row.lightningReceiptID ? (
            <Button variant="quiet" aria-expanded={selected} onClick={() => openWallet(row)}>
              {selected?"Close Lightning details":["completed","refunded","expired"].includes(row.status)?"View Lightning receipt":"View Lightning details"}
            </Button>
          ) : !row.nativeIntent && ["prepared", "submitted"].includes(row.status) ? (
            <Button variant="quiet" onClick={() => void openWallet(row)}>
              View saved operation in wallet →
            </Button>
          ) : (
            <Button variant="quiet" aria-haspopup="dialog" onClick={() => openWallet(row)}>
              View receipt
            </Button>
          )}
          {row.tradeID && row.breakdown && (
            <Button variant="quiet" onClick={() => onMovementReceipt(row.id)}>View movement receipt</Button>
          )}
        </div>
        {children}
      </div>
    </article>
  );
});

// Inspect the loaded observation, not another command receipt or payment path.
// The SDK's history amount is a wallet movement, not an itemized recipient/fee quote.
export function ActivityReceipt({row,onClose}:{row:Entry;onClose:()=>void}) {
  const observed=["observed","completed","broadcast","confirmed"].includes(row.status);
  const title=row.tradeID?`Trade ${row.tradeID.slice(-6)}`:!observed?"Wallet operation":row.kind==="Ark renewal"?"Wallet renewal":
    row.kind==="Bitcoin withdrawal"?row.kind:row.direction==="in"?"Bitcoin received":"Bitcoin sent";
  return <Dialog open onClose={onClose} title={title} description="Amount and latest payment status.">
    <div className="form-stack activity-receipt">
      <div>
        <p className="caption">{row.tradeID?row.kind==="Trade lock"?"Locked for this trade":"Net wallet movement":!observed?"Planned amount":row.kind==="Ark renewal"?"Renewed amount":
          (row.entity||row.nativeIntent)&&row.direction==="out"?"Recipient amount":
          row.direction==="in"?"Amount added to your wallet":"Amount leaving your wallet"}</p>
        <p className="amount-medium">{sats(String(row.amount))} <small>sats</small></p>
      </div>
      <p role="status">{activityStatus(row)}</p>
      {row.breakdown&&<dl className="value-list" aria-label="Trade movement breakdown">
        <div><dt>Trade amount</dt><dd>{sats(String(row.breakdown.tradeAmount))} sats</dd></div>
        <div><dt>Sale principal contributed</dt><dd>{sats(String(row.breakdown.principal))} sats</dd></div>
        <div><dt>Deposit contributed</dt><dd>{sats(String(row.breakdown.deposit))} sats</dd></div>
        <div><dt>Deposit returned</dt><dd>{sats(String(row.breakdown.returned))} sats</dd></div>
        {row.breakdown.compensation&&<div><dt>Compensation {row.breakdown.compensation.received?"received":"pending"}</dt><dd>{sats(String(row.breakdown.compensation.amount))} sats</dd></div>}
        <div><dt>Deposit withheld or forfeited</dt><dd>{sats(String(row.breakdown.penalty))} sats</dd></div>
        <div><dt>{row.kind==="Trade"?"Fees from your contribution":"Fee"}</dt><dd>{sats(String(row.breakdown.fee))} sats</dd></div>
        <div><dt>Total received</dt><dd>{sats(String(row.breakdown.payout))} sats</dd></div>
        <div><dt>Net wallet movement</dt><dd>{row.net!>0?"+":""}{sats(String(row.net))} sats</dd></div>
      </dl>}
      <dl className="value-list">
        <div><dt>Operation</dt><dd>{row.kind}</dd></div>
        {row.address&&<div><dt>Recipient</dt><dd><code>{row.address}</code></dd></div>}
        {row.createdAt!==undefined&&<div><dt>Recorded</dt><dd><time dateTime={new Date(row.createdAt).toISOString()}>{new Date(row.createdAt).toLocaleString()}</time></dd></div>}
        {row.fee!==undefined&&<><div><dt>{row.nativeIntent?"Fee":"Quoted fee"}</dt><dd>{sats(String(row.fee))} sats</dd></div>{row.direction==="out"&&<div><dt>Total leaving wallet</dt><dd>{sats(String(row.amount+row.fee))} sats</dd></div>}</>}
        {row.refundedAmount!==undefined&&<div><dt>Returned</dt><dd>{sats(String(row.refundedAmount))} sats</dd></div>}
      </dl>
      {row.txid&&<Disclosure title="Transaction details">
        <p className="caption">{row.kind==="Bitcoin withdrawal"?"Bitcoin":"Ark"} transaction</p>
        <code>{row.txid}</code>
        {row.kind==="Ark transfer"&&!row.entity&&<p className="caption">This history records the wallet movement. It does not include the recipient or a separate fee breakdown.</p>}
      </Disclosure>}
      <Button variant="primary" onClick={onClose}>Done</Button>
    </div>
  </Dialog>;
}
