import {memo,useId,type ReactNode} from "react";
import {Button,Dialog,Disclosure,Empty} from "../ui/controls";
import {ArrowDownLeft,ArrowUpRight,RefreshCw,LockKeyhole,Clock3,Undo2,Handshake,ChevronRight} from "lucide-react";
import {sats} from "../protocol";
import {ActivityDays,ActivityTime} from "../ui/ActivityDates";
import {activitySign} from "./activity-presentation";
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
const recordedAt = (row: Entry) => row.createdAt;

export function PaymentHistory({ items, showEmpty, children }: {
  items: Entry[];
  showEmpty: boolean;
  children: (entry: Entry) => ReactNode;
}) {
  if (!items.length && showEmpty) return (
    <Empty title="No wallet payments yet.">
      Send or receive Bitcoin to get started.
    </Empty>
  );
  return <div className="payment-history">
    <ActivityDays items={items} timestamp={recordedAt}>{children}</ActivityDays>
  </div>;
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
  const description = useId();
  const pendingTrade = row.kind === "Trade" && row.net === undefined;
  const title = row.kind === "Trade lock" ? `Locked for trade ${row.tradeID!.slice(-6)}`
    : row.kind === "Trade" ? `Trade ${row.tradeID!.slice(-6)}` : row.kind;
  const direction = pendingTrade ? "pending" : row.kind === "Trade lock" ? "locked"
    : row.kind === "Ark renewal" ? "renewal" : row.direction;
  const label = direction === "locked" ? "Locked" : row.net === 0 ? "No net change"
    : direction === "renewal" ? "Renewal" : direction === "in" ? "Incoming" : "Outgoing";
  const sign = activitySign(row);
  const Direction = row.status === "refunded" ? Undo2 : direction === "locked" ? LockKeyhole
    : direction === "renewal" ? RefreshCw : pendingTrade ? Clock3 : row.kind === "Trade" ? Handshake
    : row.direction === "in" ? ArrowDownLeft : ArrowUpRight;
  const saved = !row.tradeID && !row.lightningReceiptID && !row.nativeIntent && ["prepared", "submitted"].includes(row.status);
  const action = row.tradeID ? "Open trade"
    : row.lightningReceiptID ? selected ? "Close Lightning details"
      : ["completed", "refunded", "expired"].includes(row.status) ? "View Lightning receipt" : "View Lightning details"
    : saved ? "View saved operation in wallet" : "View receipt";
  const canCheck = row.kind === "Bitcoin withdrawal" &&
    (row.nativeIntent || ["observed", "broadcast", "confirmed"].includes(row.status));
  const statusText = activityStatus(row);
  return (
    <article
      className="payment-history-row"
      data-wallet-activity-id={row.id}
      data-status={row.status}
      data-direction={direction}
      data-sign={sign}
    >
      <Direction aria-hidden="true" />
      <button type="button" className="payment-entry" aria-label={action} aria-describedby={description}
        aria-expanded={row.lightningReceiptID ? selected : undefined}
        aria-haspopup={!row.tradeID && !saved ? "dialog" : undefined}
        onClick={() => openWallet(row)}>
        <span id={description} className="payment-history-detail">
          <strong className="payment-history-title">
            <span>{title}</span>
            <span className="sr-only"> · </span>
            <span className="payment-value">
              {pendingTrade ? "Pending" : <>
                <span aria-hidden="true" data-sign={sign}/>{sats(String(row.amount))} sats
              </>}
            </span>
          </strong>
          <span className="payment-history-info">
            <span>
              {statusText}
              {row.backupPending
                ? ["completed", "observed", "broadcast", "confirmed"].includes(row.status)
                  ? " · completion backup pending"
                  : " · backup pending"
                : ""}
            </span>
            <ActivityTime at={row.createdAt}/>
          </span>
          {!pendingTrade && <span className="status-label sr-only">{label}</span>}
          {row.fee !== undefined && (row.fee !== 0 || row.kind === "Bitcoin withdrawal") && (
            <small>{row.kind==="Bitcoin withdrawal"?"Fee":"Quoted fee"}: {sats(String(row.fee))} sats{row.kind==="Bitcoin withdrawal" ? ` · Total ${sats(String(row.amount+row.fee))} sats` : ""}</small>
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
        </span>
        <ChevronRight aria-hidden="true" />
      </button>
      {checkBitcoin && canCheck && (
        <Button variant="quiet" className="payment-history-action"
          disabled={confirmation?.pending}
          onClick={() => void checkBitcoin(row.id)}>
          {confirmation?.pending ? "Checking Bitcoin confirmation…" : "Check Bitcoin confirmation"}
        </Button>
      )}
      {confirmation?.error && <small role="status">{confirmation.error}</small>}
      {row.tradeID && row.breakdown && (
        <Button variant="quiet" className="payment-history-action" onClick={() => onMovementReceipt(row.id)}>View movement receipt</Button>
      )}
      {children}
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
