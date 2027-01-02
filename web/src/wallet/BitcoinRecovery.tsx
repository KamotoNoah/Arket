import { useState, useRef, useLayoutEffect, useEffect } from "react";
import { CHAIN } from "../deployment";
import { wallet } from "./client";
import { ExitActivity } from "./ExitActivity";
import { exitDuration } from "./exit-timing";
import type { WalletState } from "./types";
import { sats } from "../protocol";
import { Button, Disclosure, Field, Notice, Section } from "../ui/controls";

type SavedOutput = NonNullable<
  WalletState["bitcoinRecovery"]
>["packages"][number];

function purpose(output: SavedOutput) {
  if (output.kind === "escrow") return "Keep trade funds locked";
  if (output.kind.startsWith("lightning-")) return "Lightning recovery";
  if (output.kind === "boarding") return "Original Bitcoin deposits";
  return "Return to your wallet";
}

function groupFor(output: SavedOutput) {
  return output.blocked ? "Needs attention" : purpose(output);
}

const groupOrder = [
  "Return to your wallet",
  "Original Bitcoin deposits",
  "Lightning recovery",
  "Keep trade funds locked",
  "Needs attention",
];

export function BitcoinRecovery({
  state,
  relays,
}: {
  state: WalletState;
  relays: string[];
}) {
  const [selected, setSelected] = useState(""),
    [maxFee, setMaxFee] = useState("10000");
  const [feeAction,setFeeAction]=useState<"execute"|"sponsor">();
  const [activity,setActivity]=useState("");
  const busy = !!activity;
  const [parent, setParent] = useState("");
  const [approved, setApproved] = useState(false),
    [error, setError] = useState("");
  const selection = useRef<HTMLSelectElement>(null),
    activityRegion = useRef<HTMLDivElement>(null),
    focusReview = useRef(false);
  const current = useRef(state.sessionActor),
    live = useRef(true);
  current.current = state.sessionActor;
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  useLayoutEffect(() => {
    if (busy) {
      if (activityRegion.current?.getClientRects().length)
        activityRegion.current.scrollIntoView({ block: "nearest", behavior: "instant" });
      return;
    }
    if (!focusReview.current) return;
    focusReview.current = false;
    if (!selection.current?.getClientRects().length) return;
    selection.current.focus({ preventScroll: true });
    selection.current.scrollIntoView({ block: "center", behavior: "instant" });
  }, [busy]);
  const recovery = state.bitcoinRecovery,
    running = recovery?.phase === "running" || recovery?.phase === "waiting";
  const packages = recovery?.packages ?? [];
  const balanceKnown = state.connected && !state.discoveryRequired && !state.marketRecoveryRequired &&
    !state.ordinaryCheckNeeded && state.availableSats !== undefined;
  const groups = groupOrder.filter((group) =>
    packages.some((item) => groupFor(item) === group),
  );
  const selectedOutput = packages.find((item) => item.outpoint === (selected || recovery?.outpoint));
  const activeGroup = selectedOutput ? groupFor(selectedOutput) : groups[0];
  const visible = packages.filter((item) => groupFor(item) === activeGroup);
  const output = selectedOutput ?? visible[0];
  const ordinary = output?.kind === "exit";
  const active = recovery?.outpoint === output?.outpoint;
  const transactions = active ? recovery?.transactions ?? [] : [];
  const finalPaymentSent = transactions.some(tx => tx.txid === output?.sweepTxid);
  const delay = output?.sweepDelay;
  const wait = delay?.type === "blocks"
    ? `${delay.value} Bitcoin ${delay.value === 1 ? "block" : "blocks"}`
    : `about ${exitDuration(delay?.value ?? CHAIN.exitDelay)}`;
  const pendingTransactions = transactions.filter(tx=>tx.status==="broadcast");
  const confirmedTransactions = transactions.filter(tx=>tx.status==="confirmed");
  const transactionURL = CHAIN.bitcoinURL.replace(/\/api$/, "")+"/tx/";
  const completed = ordinary && active && recovery?.phase === "done";
  const [attempted, setAttempted] = useState("");
  const resume = ordinary && (attempted === output.outpoint || (active && recovery?.phase === "paused"));
  const issue =
    error ||
    (recovery?.outpoint === output?.outpoint ? recovery?.error : undefined);
  const [reviewFunds, setReviewFunds] = useState(false);
  const choosing = ordinary && !reviewFunds && !running && !completed;
  const fundingNeeded = reviewFunds && ordinary && recovery?.feeShortfall?.outpoint === output.outpoint;
  const [copyStatus, setCopyStatus] = useState("");
  const feeAddress = recovery?.feeAddress && (
    <div>
      <p>Bitcoin fee funding address</p>
      <code aria-label="Bitcoin fee funding address">{recovery.feeAddress}</code>
    </div>
  );

  async function requestFees(action:"execute"|"sponsor"){
    const quoteParent=action==="sponsor" ? parent || output?.feeParents?.[0] : undefined;
    setFeeAction(undefined);
    if(await run("quote",quoteParent))setFeeAction(action);
  }
  async function run(
    action: "quote" | "review" | "prepare" | "sponsor" | "execute" | "stop", quoteParent?:string,
  ) {
    const session = state.sessionActor;
    setActivity(action==="stop" ? "Pausing unilateral exit…" : "Preparing to check your wallet…");
    const isCurrent = () => live.current && current.current === session;
    focusReview.current = (action === "review" && !reviewFunds);
    if (output) setSelected(output.outpoint);
    if (action === "prepare" || action === "execute") setReviewFunds(true);
    if (action === "execute" && output) setAttempted(output.outpoint);
    setError("");
    if (
      action === "review" ||
      action === "prepare" ||
      action === "sponsor"
    )
      setApproved(false);
    try {
        await wallet.bitcoinRecovery(
          action,
          relays,
          output?.outpoint,
          ordinary && feeAction && recovery?.quote ? String(recovery.quote.limit) : maxFee,
          action==="quote" ? quoteParent : output?.feeParents?.includes(parent)
            ? parent
            : output?.feeParents?.[0],
          output?.sponsorships?.map((value) => value.child),
          ({exitStage}) => { if (exitStage && isCurrent()) setActivity(exitStage); },
        );
      return isCurrent();
    } catch (e) {
      if (isCurrent())
        setError(e instanceof Error ? e.message : "Unilateral exit paused.");
    } finally {
      if (isCurrent()) setActivity("");
    }
  }
  const toolsPanel = (<>
      <div className="action-row">
        <Button variant="primary"
          disabled={busy || running || relays.some((url) => !url)}
          onClick={() => void run("review")}
        >
          Review unilateral exit
        </Button>

      </div>
      <Disclosure title="Recovery limits">
        <p>
          You approve these Bitcoin transactions on this device. A different
          device with active access prevents recovery from starting here.
          Disabling device access cannot revoke a Bitcoin transaction that was
          already signed.
        </p>
        <p>
          Finding deposits needs Ark and Bitcoin services and pauses new
          conversions in this wallet. Existing offline addresses keep their terms.
          You can use saved unilateral exit records without Ark.
          Recovery of the original Bitcoin deposits requires confirmation that
          their conversion was cancelled.
        </p>
        <p>
          Trade recovery keeps the funds locked under the same contract. It does
          not pay the trade amount to either trader. After an approved release,
          refund or dispute payment, each trader can recover their own outputs.
        </p>
      </Disclosure>
  </>);
  return (
    <Section
      title="Unilateral exit"
      label="Unilateral exit"
      description={recovery ? undefined : "Move your Ark funds to a Bitcoin address controlled by your recovery phrase."}
    >
      {(!recovery || (ordinary && !running && !completed && !output.blocked)) && <p className="caption">
        An exit can take a long time. Bitcoin may need to confirm several earlier transactions.
        The {delay ? "required" : "standard"} wait of <strong>{wait}</strong> starts when Bitcoin confirms the transaction that locks your funds.
        Your wallet can then send the final payment, which also needs confirmation.
      </p>}
      {fundingNeeded && recovery && (
        <div className="recovery-funding" role="region" aria-label="Recovery network fee">
          <h3>{recovery.feeBalance?.pending ? "Waiting for your fee payment" : "Add Bitcoin for the network fee"}</h3>
          <p>{recovery.feeBalance?.pending
            ? `${sats(String(recovery.feeBalance.pending))} sats are awaiting confirmation. Check the balance after the payment confirms.`
            : recovery.feeBalance && recovery.feeBalance.confirmed === recovery.feeShortfall?.confirmed
              ? `Send ${sats(String(recovery.feeShortfall.topUp))} sats to the fee address below. This top-up includes your current balance in the calculation and allows for the remaining approved fees. Check the balance after it confirms.`
              : "Check the fee balance before sending another payment."}</p>
          {recovery.feeBalance && <p>Available for fees: <strong>{sats(String(recovery.feeBalance.confirmed))} sats</strong></p>}
          {feeAddress}
          <p className="caption">The wallet needs enough for the network fee and at least 546 sats to return as change. That change stays yours.</p>
          {recovery.feeAddress && <a href={CHAIN.bitcoinURL.replace(/\/api$/, "") + "/address/" + recovery.feeAddress} target="_blank" rel="noreferrer">View fee payments on Bitcoin</a>}
          <div className="action-row">
            {recovery.feeAddress && <Button onClick={async()=>{
              try {await navigator.clipboard.writeText(recovery.feeAddress!);setCopyStatus("Address copied");}
              catch {setCopyStatus("Select the address above and copy it.");}
            }}>Copy fee address</Button>}
            <Button variant="primary" disabled={busy} onClick={()=>void run("review")}>Check fee balance</Button>
          </div>
          {error && <Notice tone="danger">{error}</Notice>}
          {!error && !recovery.feeBalance && <Notice tone="caution">The fee balance couldn’t be verified. Check again before sending another payment.</Notice>}
          <span role="status">{copyStatus}</span>
          <Button disabled={busy} onClick={()=>{setReviewFunds(false);setApproved(false);}}>Back to funds</Button>
        </div>
      )}
      {!recovery && !busy && toolsPanel}
      {busy && <div ref={activityRegion}><ExitActivity message={activity}/></div>}
      {recovery?.feeBalance?.pendingTxids?.map(txid=><p key={txid}><a href={CHAIN.bitcoinURL.replace(/\/api$/,"")+"/tx/"+txid} target="_blank" rel="noreferrer">Fee deposit awaiting confirmation · {txid.slice(0,10)}…</a></p>)}

      {feeAction && recovery?.quote && ordinary && active && <div className="recovery-funding" role="region" aria-label="Approve Bitcoin fees">
        <h3>Approve Bitcoin fees</h3>
        {recovery.quote.count > 0
          ? <p>Up to <strong>{sats(String(recovery.quote.remaining))} sats</strong> in new fees for {recovery.quote.count} earlier {recovery.quote.count === 1 ? "transaction" : "transactions"} at {recovery.feeRate} sat/vB.</p>
          : <p>This estimate includes no new fees for earlier transactions.</p>}
        {!!recovery.quote.retained && <p>Previously allocated fees: {sats(String(recovery.quote.retained))} sats.</p>}
        <p>The final payment has a fixed fee of {output.sweepFee} sats, already deducted from the amount you receive.</p>
        {recovery.feeBalance && recovery.quote.count>0 && recovery.quote.remaining+546>recovery.feeBalance.confirmed && <>
          <p>Estimated funding for the remaining steps: {sats(String(Math.max(330,recovery.quote.remaining+546-recovery.feeBalance.confirmed)))} additional sats, including change. {recovery.feeBalance.pending ? "An incoming payment is pending. Wait for confirmation before adding more." : "You can fund this address before continuing."}</p>{feeAddress}
        </>}
        <div className="action-row"><Button onClick={()=>setFeeAction(undefined)}>Back</Button>
        <Button variant="primary" disabled={busy} onClick={()=>{void run(feeAction);setFeeAction(undefined);}}>Approve and continue</Button></div>
      </div>}
      {recovery && !feeAction && (
        <div className="recovery-workspace">
          {!ordinary && <dl className="value-list">
            <div>
              <dt>Available to spend in your Ark wallet</dt>
              <dd>{balanceKnown ? `${sats(state.availableSats!)} sats` : "Balance unverified"}</dd>
            </div>
          </dl>}
          {!ordinary && <p className="caption">Saved Bitcoin outputs are recovery records and may include funds already spent.</p>}
          {ordinary && !fundingNeeded && <h3>{completed ? "Bitcoin received"
            : choosing ? "Which funds do you want to recover?"
            : !running ? "Review your payment"
            : recovery.phase === "waiting" ? "Waiting to send your final payment"
            : finalPaymentSent ? "Confirming your final payment"
            : "Checking earlier Bitcoin transactions"}</h3>}
          {!busy && !fundingNeeded && !choosing && !output?.blocked && <p role="status">{completed ? "Recovery complete. Bitcoin confirmed your payment." :
            ordinary && active && recovery.phase === "paused" ? "Recovery paused. Previously sent transactions remain on Bitcoin." :
            ordinary && recovery.stage === "Review the saved output and additional Bitcoin fee budget." ? (resume ? "Your saved recovery is ready to continue." : "Review the destination before continuing.") : recovery.stage}</p>}
          {active && recovery.phase === "waiting" && output && <p><a href={transactionURL+output.outpoint.split(":")[0]} target="_blank" rel="noreferrer">View the transaction that starts the Bitcoin waiting period</a></p>}
          {(!ordinary || choosing) && (groups.length > 1 || (!ordinary && groups.length > 0)) && (
            <Field label="Recovery purpose">
              <select
                value={activeGroup}
                disabled={busy || running || groups.length === 1}
                onChange={(event) => {
                  setSelected(
                    packages.find(
                      (item) => groupFor(item) === event.target.value,
                    )!.outpoint,
                  );
                  setApproved(false);
                  setError("");
                }}
              >
                {groups.map((group) => (
                  <option key={group} value={group}>
                    {group} (
                    {packages.filter((item) => groupFor(item) === group).length}
                    )
                  </option>
                ))}
              </select>
            </Field>
          )}
          {packages.length === 0 && (
            <p>
              No saved outputs were found. Use Find Bitcoin deposits to check
              for original deposits.
            </p>
          )}
          {output && (
            <>
              {(!ordinary || choosing) && <Field label="Saved Bitcoin output">
                <select
                  ref={selection}
                  value={output.outpoint}
                  disabled={busy || running}
                  onChange={(event) => {
                    setSelected(event.target.value);
                    setError("");
                    setApproved(false);
                  }}
                >
                  {visible.map((value) => (
                    <option key={value.outpoint} value={value.outpoint}>
                      {sats(String(value.value))} sats ·{" "}
                      {value.kind.startsWith("lightning-")
                        ? value.kind.replace("lightning-", "Lightning ")
                        : purpose(value)}{" "}
                      {visible.length > 1 && `· ${value.outpoint.slice(0, 8)}…${value.outpoint.slice(-8)}`}
                    </option>
                  ))}
                </select>
              </Field>}
              {choosing && !output.blocked && <>
                <p>Next, you’ll see how much you’ll receive and approve a network fee limit.</p>
                <Button variant="primary" onClick={()=>setReviewFunds(true)}>Continue</Button>
              </>}
              {output.kind === "escrow" && (
                <Notice tone="caution">
                  This saved output holds {sats(String(output.value))} sats in trade escrow.
                  Recovering it to Bitcoin keeps the trade contract in place. Available to withdraw from this output: 0 sats.
                </Notice>
              )}
              {ordinary && !output.blocked && !choosing && !fundingNeeded && !running && output.sweepAddress && <dl className="value-list">
                <div><dt>{completed ? "Amount received" : "Amount after the recovery fee"}</dt><dd>{sats(String(output.value - (output.sweepFee ?? 0)))} sats</dd></div>
                <div><dt>Your Bitcoin destination</dt><dd><code>{output.sweepAddress}</code></dd></div>
              </dl>}
              {ordinary && !output.blocked && !choosing && !fundingNeeded && !running && <Disclosure title="How to spend the recovered Bitcoin">
                <p>This saved payment returns Bitcoin to the address above. To spend it after confirmation, restore your Arket recovery phrase privately in a Bitcoin wallet that supports this network and single-signature Taproot (BIP86). Select account 0 and verify that the first receiving address matches the address above.</p>
                <p>Derivation path: <code>{CHAIN.sdk==="bitcoin"?"m/86′/0′/0′/0/0":"m/86′/1′/0′/0/0"}</code>. Use {CHAIN.sdk==="bitcoin"?"Bitcoin mainnet":"Mutinynet"}.</p>
              </Disclosure>}
              {completed && output.sweepTxid && <a href={CHAIN.bitcoinURL.replace(/\/api$/, "") + "/tx/" + output.sweepTxid} target="_blank" rel="noreferrer">View transaction</a>}
              {(!ordinary || choosing) && <Disclosure title="Technical details">
                <code>{output.outpoint}</code>
              </Disclosure>}
              {output?.blocked && (
                <Notice tone="danger">{output.blocked} {output.spendCheckTxid&&<a href={transactionURL+output.spendCheckTxid} target="_blank" rel="noreferrer">View Bitcoin transaction</a>}</Notice>
              )}
              {ordinary && output.blocked && reviewFunds && <Button onClick={()=>{setReviewFunds(false);setApproved(false);}}>Back to funds</Button>}
              {!choosing && !fundingNeeded && !output.blocked && !completed && !(ordinary && running) && (
                <>
                  {output?.kind === "boarding" ? (
                    <div className="recovery-step">
                      <h3>Prepare deposit recovery</h3>
                      <p>
                        Check and back up the transaction that returns these
                        funds to your wallet. Review its fee before sending it.
                      </p>
                      <Button
                        disabled={busy || running || !!output.blocked}
                        onClick={() => void run("prepare")}
                      >
                        Prepare deposit recovery
                      </Button>
                    </div>
                  ) : output?.kind === "lightning-fragments" ? (
                    <div className="recovery-step">
                      <h3>Combine saved Lightning fragments</h3>
                      <p>
                        Combine the saved payment outputs into one recovery
                        transaction. Review its fee after both backups finish.
                      </p>
                      <Button
                        disabled={busy || running || !!output.blocked}
                        onClick={() => void run("prepare")}
                      >
                        Prepare combined Lightning recovery
                      </Button>
                    </div>
                  ) : (
                    <dl className="value-list">
                      <div>
                        <dt>{ordinary ? "Recovery transaction fee" : "Saved sweep fee"}</dt>
                        <dd>{sats(String(output?.sweepFee ?? 0))} sats</dd>
                      </div>
                    </dl>
                  )}
                  {output?.kind === "lightning-claim" && (
                    <Notice tone="caution">
                      This claim reveals the payment secret. Arket stops new
                      claims close to the refund deadline. The Bitcoin waiting
                      period still applies, and the sender may be able to refund
                      the payment first.
                    </Notice>
                  )}
                  {output?.kind === "lightning-refund" && (
                    <Notice tone="caution">
                      You must wait for the original Bitcoin refund delay. This
                      can be longer than a refund through the Ark provider.
                    </Notice>
                  )}
                  <div className="recovery-step">
                    {ordinary ? <p>You’ll see the estimated fees before any transactions are sent.</p> : <h3>Fund Bitcoin network fees</h3>}
                    {!ordinary && <Field label="Maximum additional Bitcoin fees (sats)">
                      <input
                        inputMode="numeric"
                        value={maxFee}
                        disabled={busy || running}
                        onChange={(event) => {
                          setMaxFee(event.target.value);
                          setApproved(false);
                        }}
                      />
                    </Field>}
                    <details className="disclosure" key={output.outpoint} open={ordinary ? undefined : true}>
                      <summary>Fee balance and advanced options</summary>
                      <div className="disclosure-content">
                    <dl className="value-list">
                      <div><dt>Confirmed Bitcoin available for fees</dt><dd>{recovery.feeBalance ? `${sats(String(recovery.feeBalance.confirmed))} sats` : "Balance unverified"}</dd></div>
                      {!!recovery.feeBalance?.pending && <div><dt>Awaiting confirmation</dt><dd>{sats(String(recovery.feeBalance.pending))} sats</dd></div>}
                      {!!recovery.feeBalance?.reserved && <div><dt>Reserved by saved fee transactions</dt><dd>{sats(String(recovery.feeBalance.reserved))} sats</dd></div>}
                    </dl>
                    {recovery.feeBalance?.confirmed === 0 && (
                      <Notice tone="caution">{recovery.feeBalance.pending ? "Wait for the incoming Bitcoin payment to confirm." : "If extra fees are needed, send Bitcoin to the fee funding address below."} Then refresh the fee balance.</Notice>
                    )}
                    <Button disabled={busy || running} onClick={() => void run("review")}>Refresh fee balance</Button>

                    <p>
                      Your wallet may need extra Bitcoin to confirm earlier transactions.
                      Set the most you’re willing to spend on these extra fees below.
                    </p>
                    {ordinary && (recovery.feeBalance?.confirmed ?? 0) > 0
                      ? <Disclosure title="Add Bitcoin for fees">{feeAddress}</Disclosure>
                      : feeAddress}
                    {recovery.feeRate !== undefined && <p className="caption">
                      Estimated network fee rate: {recovery.feeRate} sat/vB.
                    </p>}
                    {!!output?.feeParents?.length && (
                      <Disclosure title="Sponsor a parent transaction (optional)">
                        <Field label="Bitcoin parent to sponsor">
                          <select
                            value={
                              output.feeParents.includes(parent)
                                ? parent
                                : output.feeParents[0]
                            }
                            disabled={busy || running}
                            onChange={(event) => {
                              setParent(event.target.value);
                              setApproved(false);
                            }}
                          >
                            {output.feeParents.map((id) => (
                              <option key={id} value={id}>
                                {id}
                              </option>
                            ))}
                          </select>
                        </Field>
                        <Button
                          disabled={busy || running || !!output.blocked}
                          onClick={() => ordinary ? void requestFees("sponsor") : void run("sponsor")}
                        >
                          Prepare fee sponsorship
                        </Button>
                        <p className="caption">
                          Preparation reserves funds for the network fee and
                          backs up a fee transaction. It does not send the
                          transaction. You cannot replace or cancel this fee
                          approval yet. A failed request does not free the
                          reserved funds.
                        </p>
                      </Disclosure>
                    )}
                    {!!output?.sponsorships?.length && (
                      <div aria-label="Saved fee sponsorships">
                        {output.sponsorships.map((value) => (
                          <div className="fee-package" key={value.child}>
                            <dl className="value-list">
                              <div>
                                <dt>Additional fee</dt>
                                <dd>
                                  {sats(String(value.fee))} sats ·{" "}
                                  {value.feeRate} sat/vB
                                </dd>
                              </div>
                            </dl>
                            <Disclosure title="Exact fee child, inputs and destination">
                              <p>Saved fee child</p>
                              <code>{value.child}</code>
                              <p>Parent</p>
                              <code>{value.parent}</code>
                              <p>Exact inputs</p>
                              {value.inputs.map((point) => (
                                <code key={point}>{point}</code>
                              ))}
                              <p>Wallet destination</p>
                              <code>{value.destination}</code>
                            </Disclosure>
                          </div>
                        ))}
                      </div>
                    )}
                      </div>
                    </details>
                  </div>
                  {!ordinary && <label className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={approved}
                      disabled={busy || running}
                      onChange={(event) => setApproved(event.target.checked)}
                    />
                    I approve this recovery transaction and the additional fee limit shown.
                    {output.kind === "escrow" && " A deadline alone does not permit payment of locked trade funds."}
                  </label>}
                  <div className="action-row">
                    {ordinary && <Button disabled={busy} onClick={()=>{setReviewFunds(false);setApproved(false);}}>Back</Button>}
                    <Button
                      variant="primary"
                      disabled={
                        busy ||
                        running ||
                        (!ordinary && !approved) ||
                        !output ||
                        output.needsPreparation ||
                        !!output.blocked
                      }
                      onClick={() => ordinary ? void requestFees("execute") : void run("execute")}
                    >
                      {output.kind === "escrow" ? "Start unilateral exit for locked escrow" : ordinary ? (resume ? "Resume unilateral exit" : "Start unilateral exit") : "Execute saved unilateral exit"}
                    </Button>
                  </div>
                </>
              )}
            </>
          )}
          {ordinary && running && recovery.phase !== "waiting" && !finalPaymentSent &&
            <p>Confirmations can take a long time. The wait of {wait} starts when Bitcoin confirms the transaction that locks your funds.</p>}
          {ordinary && running && <p>Keep this wallet open to continue automatically. You can pause and resume later{recovery.phase==="waiting"?" without restarting the wait":""}.</p>}
          {running && (
            <Button disabled={busy} onClick={() => void run("stop")}>
              Pause unilateral exit
            </Button>
          )}
        </div>
      )}
      {transactions.length > 0 && <Disclosure title={`Bitcoin transactions (${transactions.length})`}>
        <p>{confirmedTransactions.length} confirmed · {pendingTransactions.length} sent, awaiting a confirmation update</p>
        {transactions.map(tx=><p key={tx.txid}><a target="_blank" rel="noreferrer" href={transactionURL+tx.txid}>{tx.status==="confirmed"?"Confirmed":"Sent"} · {tx.txid.slice(0,10)}…</a></p>)}
      </Disclosure>}
      {recovery?.partialDeposits && !error && <p role="status">Some deposit addresses could not be checked. Your saved unilateral exit records are still available. Use Find Bitcoin deposits to retry.</p>}
      {recovery && (!ordinary || choosing || completed) && <Disclosure title="Recovery tools">{toolsPanel}</Disclosure>}
      {issue && !output?.blocked && !fundingNeeded && <Notice tone="danger">{ordinary && issue === "Failed to fetch"
        ? "Your wallet couldn’t reach a recovery service. Check your connection and try again with the same saved funds."
        : issue}</Notice>}
    </Section>
  );
}
