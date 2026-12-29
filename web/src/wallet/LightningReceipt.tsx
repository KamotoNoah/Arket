import {WalletSigningReview} from "./WalletSigningReview";
import {PaymentFunds} from "./PaymentFunds";
import { useEffect, useRef, useState } from "react";
import { Clock3 } from "lucide-react";
import { PaymentMark } from "../ui/SuccessSplash";
import { Button, Dialog, Disclosure, HelpTip, Notice } from "../ui/controls";
import { timeLeft, useNow } from "../ui/time";
import { sats } from "../protocol";
import { wallet } from "./client";
import { receivingFee, type WalletState, type LightningDetails } from "./types";
import { ReceiveCode, missingLightningQuote } from "./ReceiveCode";
export function LightningReceiveDetails({ value, pending, onContinue, onRecovery, onDone }: {
    value: NonNullable<WalletState["lightning"]>;
    pending?: boolean;
    onContinue: (id: string) => void;
    onRecovery: () => void;
    onDone?: () => void;
}) {
    const now = useNow(30_000, value.expiresAt === undefined ? undefined : value.expiresAt * 1000);
    const payWindowClosed = value.expiresAt !== undefined && now >= value.expiresAt * 1000;
    // People decide on a waiting invoice by how long they have, not by clock arithmetic.
    const deadline = (epoch: number) => {
      const left = timeLeft(epoch, now);
      return `${new Date(epoch * 1000).toLocaleTimeString()}${left ? ` (${left})` : ""}`;
    };
    // Invoice verification confirms what the sender paid. Only a settled
    // wallet claim can present the net amount as credited to Ark.
    const credited = value.phase === "ready" && !value.lnurl;
    const paid = value.phase === "ready" || value.phase === "claiming";
    const amount = credited ? value.expectedAmount : value.payAmount;
    const showSender = !paid || credited;
    const fee = receivingFee(value);
    const expired = value.phase === "waiting" && payWindowClosed;
    return <>
    {paid ? <div className="payment-result" role="status" aria-atomic="true">
      {value.phase === "claiming" ? <Clock3 className="payment-wait" aria-hidden="true"/> : <PaymentMark/>}
      <strong>{credited ? "Payment received" : "Lightning invoice paid"}</strong>
      {amount !== undefined && <span className="splash-amount">{credited ? "+" : ""}{sats(String(amount))} <small>sats</small></span>}
      <p>{value.stage}</p>
    </div> : <p role="status">{!expired ? value.stage : value.lnurl
      ? "Invoice expired. Check your wallet activity for incoming funds."
      : "Invoice expired. Any payment already in progress can still be checked in Activity."}</p>}
    {value.invoice && <>
      {(showSender || value.expectedAmount !== undefined) && <dl className="value-list">
        {showSender && value.payAmount !== undefined &&
          <div><dt>{credited ? "Sender paid" : "Sender pays"}</dt><dd>{sats(String(value.payAmount))} sats</dd></div>}
        {!credited && value.expectedAmount !== undefined &&
          <div><dt>{paid ? "Expected in Ark" : "You receive in Ark"}</dt><dd>{sats(String(value.expectedAmount))} sats</dd></div>}
        {fee !== undefined && <div><dt className="help-label">Receiving fee<HelpTip label="Lightning receiving fee">The difference between the Lightning invoice amount and the Ark funds you receive. It is included in the sender's payment.</HelpTip></dt><dd>{sats(String(fee))} sats</dd></div>}
      </dl>}
      {value.phase === "waiting" && !payWindowClosed && <>
        {fee===undefined && <p className="caption">{missingLightningQuote}</p>}
        <ReceiveCode value={value.invoice} label="invoice"/>
      </>}
      {!paid && <p className="caption">Invoice expires {deadline(value.expiresAt!)}{value.refundAt!==undefined&&`. Refund deadline ${deadline(value.refundAt)}`}</p>}
      {value.phase==="claiming" && value.refundAt!==undefined && <p className="caption">Refund deadline {deadline(value.refundAt)}</p>}
    </>}
    {value.warning && <Notice tone="caution">{value.warning}</Notice>}
    {value.error && <Notice tone="caution">{value.error}</Notice>}
    {value.id && value.invoice && value.phase === "paused" && value.error && !value.recoveryIssue &&
            <Button disabled={pending} onClick={() => onContinue(value.id!)}>Continue saved invoice</Button>}
    {value.recoveryIssue && <Button onClick={onRecovery}>Recovery settings</Button>}
    {onDone && ["ready", "expired"].includes(value.phase) && <Button variant="primary" onClick={onDone}>Done</Button>}
  </>;
}
export function LightningSendDetails({ value, pending, canPay, state, onSubmit, onRecovery, onDone }: {
    value: NonNullable<WalletState["lightningSend"]>;
    pending?: boolean;
    canPay: boolean;
    state: WalletState;
    onSubmit: (id: string) => void;
    onRecovery: () => void;
    onDone: () => void;
}) {
    const terminal = ["paid", "refunded"].includes(value.phase);
    const awaitingApproval = !value.funding && !value.attemptStatus && !value.recoveryIssue &&
        ["review", "paused"].includes(value.phase);
    return <div className="form-stack">
    <p role="status">{value.stage}</p>
    {value.phase === "quoting" && <PaymentFunds state={state} fee="checking"/>}
    {value.id && value.amount !== undefined && value.fundAmount !== undefined && <>
      <dl className="value-list payment-review">
        {value.target&&<div><dt>Recipient</dt><dd>{value.target}</dd></div>}
        <div><dt>Invoice</dt><dd>{sats(String(value.amount))} sats</dd></div>
        <div><dt className="help-label">Quoted fee<HelpTip label="Lightning quoted fee">The total cost minus the invoice amount. Review the total before paying. If the quote changes, you must approve it again.</HelpTip></dt><dd>{sats(String(value.fundAmount - value.amount))} sats</dd></div>
        <div><dt>Total cost</dt><dd>{sats(String(value.fundAmount))} sats</dd></div>
      </dl>
      {awaitingApproval && !pending && <PaymentFunds state={state} amount={String(value.fundAmount)}/>}
      {!terminal && value.refundAt!==undefined && <p className="caption">If payment fails, a refund can be requested after the Bitcoin waiting period. Refund available after {new Date(value.refundAt! * 1000).toLocaleTimeString()}.</p>}
      {value.phase === "refunded" && <p>{sats(String(value.fundAmount))} sats returned to your wallet.</p>}
      {terminal && <Button variant="primary" onClick={onDone}>Done</Button>}
      {awaitingApproval && <>
        <WalletSigningReview effect="Fund Lightning payment" outputs={[{label:"Lightning swap lockup",amount:String(value.fundAmount),person:{label:"Lightning solver",service:true}}]} note="The lockup covers the invoice and quoted fee shown above. Refund conditions stay with this exact payment."/>
        <Button variant="primary" disabled={pending || !canPay} onClick={() => onSubmit(value.id!)}>Pay {value.fundAmount} sats</Button>
      </>}
      {(value.funding || value.attemptStatus) && !value.recoveryIssue && value.phase === "paused" &&
                <Button disabled={pending} onClick={() => onSubmit(value.id!)}>Continue saved Lightning payment</Button>}
    </>}
    {value.error && <Notice tone={value.attemptStatus || value.recoveryIssue ? "caution" : "danger"}>{value.error}</Notice>}
    {value.diagnostic&&<Disclosure title="Quote details"><p>{value.diagnostic}</p></Disclosure>}
    {value.recoveryIssue && <Button onClick={onRecovery}>Recovery settings</Button>}
  </div>;
}
type Query = {
    id: string;
    account?: string;
    session?: string;
    view?: LightningDetails;
    error?: string;
};
const terminal = (view: LightningDetails) => view.lightning ? ["ready", "expired"].includes(view.lightning.phase) :
    !!view.lightningSend && ["paid", "refunded", "expired"].includes(view.lightningSend.phase);
// Display selection belongs to this mounted view. SDK queries never replace the
// receiving owner's live operation; superseded/closed/account-stale replies are ignored.
export function LightningReceipt({ id, state, onClose, onSettings }: {
    id: string;
    state: WalletState;
    onClose: () => void;
    onSettings: () => void;
}) {
    const [query, setQuery] = useState<Query>(), [retry, setRetry] = useState(0), [pending, setPending] = useState(false), [actionError, setActionError] = useState("");
    const current = useRef({ id, account: state.accountID, session: state.sessionActor });
    current.current = { id, account: state.accountID, session: state.sessionActor };
    const mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const matches = (request: typeof current.current) => mounted.current && request.id === current.current.id && request.account === current.current.account && request.session === current.current.session;
    const selected = query?.id === id && query.account === state.accountID && query.session === state.sessionActor;
    const view = selected ? query.view : undefined;
    useEffect(() => {
        let active = true;
        const request = { ...current.current };
        setQuery(previous => ({ ...request, view: previous?.id === id && previous.account === request.account && previous.session === request.session ? previous.view : undefined }));
        void wallet.lightningDetails(id).then(reply => {
            if (!active || !matches(request))
                return;
            const value = reply.lightningDetails;
            if (!value || value.lightning?.id !== id && value.lightningSend?.id !== id)
                throw new Error("Receipt unavailable");
            setQuery({ ...request, view: value });
        }).catch(() => {
            if (active && matches(request))
                setQuery(previous => ({ ...request, view: previous?.id === id ? previous.view : undefined,
                    error: "This saved record could not be opened. Try again. If it is missing on this device, restore its wallet backup." }));
        });
        return () => { active = false; };
    }, [id, state.accountID, state.sessionActor, state.activityRevision, retry]);
    async function resume() {
        if (pending || !view)
            return;
        const request = { ...current.current };
        setPending(true);
        setActionError("");
        try {
            if (view.lightning)
                await wallet.receiveLightning(undefined, id);
            else
                await wallet.payLightning(id);
        }
        catch (error) {
            if (matches(request))
                setActionError(error instanceof Error ? error.message : "The saved operation could not continue. Its records are unchanged.");
        }
        finally {
            if (matches(request)) {
                setPending(false);
                setRetry(value => value + 1);
            }
        }
    }
    const recovery = () => { onClose(); onSettings(); };
    if (!view)
        return <div className="form-stack" aria-live="polite">
    {selected && query.error ? <><Notice tone="caution">{query.error}</Notice><Button onClick={() => setRetry(value => value + 1)}>Retry receipt</Button></> :
                <p className="loading-status" role="status">Opening Lightning details…</p>}
  </div>;
    const canPay = state.connected && !state.marketRecoveryRequired && !state.ordinaryCheckNeeded && !query?.error &&
        BigInt(state.availableSats ?? "0") >= BigInt(view.lightningSend?.fundAmount ?? 0);
    return <Dialog open onClose={onClose} title={terminal(view) ? "Lightning receipt" : "Lightning details"} description="Amount, fees and latest payment status." focusSelector="[data-dialog-heading]">
    {view.lightning && <LightningReceiveDetails value={view.lightning} pending={pending} onContinue={() => void resume()} onRecovery={recovery} onDone={onClose}/>}
    {view.lightningSend && <section role="region" aria-label="Lightning payment"><LightningSendDetails state={state} value={view.lightningSend} pending={pending} canPay={!!canPay} onSubmit={() => void resume()} onRecovery={recovery} onDone={onClose}/></section>}
    {pending && <p className="loading-status" role="status">Continuing the saved action…</p>}
    {selected && query.error && <Notice tone="caution">{query.error}<Button onClick={() => setRetry(value => value + 1)}>Retry receipt</Button></Notice>}
    {actionError && <Notice tone="caution">{actionError}</Notice>}
  </Dialog>;
}
