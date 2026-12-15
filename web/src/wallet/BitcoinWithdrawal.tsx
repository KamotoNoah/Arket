import {CopyOutpoint} from "../ui/CopyOutpoint";
import {WalletSigningReview} from "./WalletSigningReview";
import {PaymentFunds} from "./PaymentFunds";
import { useEffect, useState } from "react";
import { wallet } from "./client";
import { sats } from "../protocol";
import type { WalletState } from "./types";
import { Button, Disclosure, Field, Notice } from "../ui/controls";

export function BitcoinWithdrawal({
  state,
  editing,
  canSend,
  destination,
}: {
  state: WalletState;
  editing: boolean;
  canSend: boolean;
  destination?:import("./destination").PaymentDestination;
}) {
  const address=destination?.address??"";
  const [amount, setAmount] = useState(""),
    [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [editingReview, setEditingReview] = useState<string>();
  useEffect(()=>{if(destination?.amount){setAmount(destination.amount);setAll(false);}},[destination?.amount]);
  const saved = state.withdrawal,
    quote = saved?.phase === "review" ? saved.review : undefined,
    review = quote?.id === editingReview ? undefined : quote;
  const pending =
    saved?.phase === "running" ||
    (!!saved?.id && !!state.financialRecovery?.unresolved);
  const unknown = !!saved?.id && saved.phase === "paused" &&
    (saved.source === "sdk" || !!state.financialRecovery?.unresolved);
  // A fresh form or an edited quote is presentation only. Neither discards
  // the retained operation nor grants permission to register another batch.
  const showForm =
    editing && !pending && !review && (!saved?.id || editingReview === "new");
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (value) {
      setError(
        value instanceof Error
          ? value.message
          : "Bitcoin withdrawal is unavailable.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="recovery-workspace"
      data-payment-panel="bitcoin"
      aria-label="Bitcoin withdrawal"
    >
      <header>
        <h3>Withdraw to Bitcoin</h3>
        <p className="caption">
          Send at least 546 sats to a Bitcoin address on your wallet’s network. Review the network
          fee before sending. Bitcoin confirmation takes longer than an Ark payment.
        </p>
      </header>
      {showForm && (
        <form
          className="form-stack"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await wallet.withdrawal({
                action: "review",
                address,
                amount: destination?.amount??(all ? undefined : amount),
              });
              setEditingReview(undefined);
            });
          }}
        >
          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={all}
              disabled={!!destination?.amount}
              onChange={(event) => setAll(event.target.checked)}
            />
            Send all available Ark funds
          </label>
          {!all && (
            <Field label="Recipient amount in sats">
              <input
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                required
                readOnly={!!destination?.amount}
                inputMode="numeric"
                pattern="[1-9][0-9]*"
              />
            </Field>
          )}
          <PaymentFunds state={state} amount={all ? undefined : destination?.amount ?? amount} fee={busy ? "checking" : "unquoted"}/>
          <Button type="submit" variant="primary" disabled={busy || !canSend || !destination}>
            Review Bitcoin withdrawal
          </Button>
        </form>
      )}
      {saved && <p role="status">{saved.stage}</p>}
      {review && (
        <div className="form-stack" aria-label="Bitcoin withdrawal review">
          <strong className="amount-medium">
            {sats(review.amount)}
            <small> sats to recipient</small>
          </strong>
          <code>{review.address}</code>
          <WalletSigningReview inputs={review.inputs} effect="Withdraw to Bitcoin" outputs={[{label:"Bitcoin recipient",amount:review.amount,person:{label:"Recipient"}},...(BigInt(review.change)>0n?[{label:"Your Ark change",amount:review.change,person:{label:"You"}}]:[]),{label:"Network fee",amount:review.fee}]}/>
          <dl className="value-list payment-review"><div><dt>Total cost</dt><dd>{sats(review.total)} sats</dd></div></dl>
          {!busy&&<PaymentFunds state={state} amount={review.total}/>}
          <Disclosure title={`${review.inputs.length} Ark inputs used`}>
            {review.inputs.map((input) => (
              <div key={input.outpoint}>
                <CopyOutpoint outpoint={input.outpoint}/>
                <p>{sats(input.value)} sats</p>
              </div>
            ))}
            {review.changeAddress && (
              <>
                <p>Wallet change destination</p>
                <code>{review.changeAddress}</code>
              </>
            )}
          </Disclosure>
          {address!==review.address&&<Notice tone="caution">The destination changed. Edit this withdrawal and review it again before sending.</Notice>}
          <Button
            variant="primary"
            disabled={busy || !canSend || address!==review.address || !!destination?.amount&&destination.amount!==review.amount}
            onClick={() =>
              void run(() =>
                wallet.withdrawal({ action: "send", id: review.id }),
              )
            }
          >
            Send {review.amount} sats to Bitcoin
          </Button>
          <Button
            variant="quiet"
            disabled={busy}
            onClick={() => setEditingReview(review.id)}
          >
            Edit withdrawal
          </Button>
        </div>
      )}
      {(saved?.id || saved?.phase === "running") && (
        <div className="form-stack">
          <strong>{sats(saved.amount ?? "0")} sats to</strong>
          <code>{saved.address}</code>
          {saved.txid && (
            <Disclosure title="Bitcoin transaction">
              <code>{saved.txid}</code>
            </Disclosure>
          )}
          {unknown && (
              <Notice tone="caution" title="Waiting for confirmation">
                {saved.error || <>The provider has not confirmed whether this withdrawal completed or was cancelled.
                Its funds stay reserved. You can spend other available funds.</>}
              </Notice>
            )}
          {saved.phase === "paused" &&
            saved.source!=="sdk"&&
            !!state.financialRecovery?.unresolved && (
              <Button
                variant="primary"
                disabled={busy || !state.recoveryVerified}
                onClick={() => void run(() => wallet.writer("resume",saved.id))}
              >
                Continue saved withdrawal
              </Button>
            )}
          {saved.txid && (
            <Button
              disabled={busy}
              onClick={() =>
                void run(() =>
                  wallet.withdrawal({ action: "check", id: saved.id }),
                )
              }
            >
              Check Bitcoin confirmation
            </Button>
          )}
          {saved.source==="sdk"&&saved.phase==="paused"&&!saved.txid&&<Disclosure title="Provider confirmation needed">
            <p>The withdrawal record is saved. A missing reply does not confirm cancellation. Arket will not send a replacement while the result is unknown.</p>
            <code>{saved.id}</code>
          </Disclosure>}
        </div>
      )}
      {editing && !pending && !review && !showForm && saved?.id && canSend && (
        <Button onClick={() => setEditingReview("new")}>
          New Bitcoin withdrawal
        </Button>
      )}
      {busy && (
        <p className="loading-status" role="status">
          Checking your Bitcoin withdrawal…
        </p>
      )}
      {(error || !unknown && saved?.error) && (
        <Notice tone="danger">{error || saved?.error}</Notice>
      )}
    </section>
  );
}
