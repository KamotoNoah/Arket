import { useState, useRef, useLayoutEffect, useEffect } from "react";
import { wallet } from "./client";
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
  const [parent, setParent] = useState("");
  const [approved, setApproved] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const selection = useRef<HTMLSelectElement>(null),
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
    if (busy || !focusReview.current) return;
    focusReview.current = false;
    if (!selection.current?.getClientRects().length) return;
    selection.current.focus({ preventScroll: true });
    selection.current.scrollIntoView({ block: "center", behavior: "instant" });
  }, [busy]);
  const recovery = state.bitcoinRecovery,
    running = recovery?.phase === "running" || recovery?.phase === "waiting";
  const packages = recovery?.packages ?? [];
  const balanceKnown = state.connected && !state.discoveryRequired && !state.marketRecoveryRequired &&
    state.inputBindingsKnown !== false && !state.ordinaryCheckNeeded && state.availableSats !== undefined;
  const groups = groupOrder.filter((group) =>
    packages.some((item) => groupFor(item) === group),
  );
  const selectedOutput = packages.find((item) => item.outpoint === selected);
  const activeGroup = selectedOutput ? groupFor(selectedOutput) : groups[0];
  const visible = packages.filter((item) => groupFor(item) === activeGroup);
  const output = selectedOutput ?? visible[0];
  const issue =
    error ||
    (recovery?.outpoint === output?.outpoint ? recovery?.error : undefined);
  async function run(
    action: "review" | "discover" | "prepare" | "sponsor" | "execute" | "stop",
  ) {
    const session = state.sessionActor;
    const isCurrent = () => live.current && current.current === session;
    focusReview.current = action === "review" || action === "discover";
    if (output) setSelected(output.outpoint);
    setBusy(true);
    setError("");
    if (
      action === "review" ||
      action === "prepare" ||
      action === "sponsor" ||
      action === "discover"
    )
      setApproved(false);
    try {
      if (action === "discover") {
        await wallet.receiveBitcoin(false);
        if (!isCurrent()) return;
        await wallet.discover();
        if (!isCurrent()) return;
        setSelected("");
        await wallet.bitcoinRecovery("review", relays);
      } else
        await wallet.bitcoinRecovery(
          action,
          relays,
          output?.outpoint,
          maxFee,
          output?.feeParents?.includes(parent)
            ? parent
            : output?.feeParents?.[0],
          output?.sponsorships?.map((value) => value.child),
        );
    } catch (e) {
      if (isCurrent())
        setError(e instanceof Error ? e.message : "Bitcoin recovery paused.");
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }
  return (
    <Section
      title="Recover to Bitcoin"
      label="Independent Bitcoin recovery"
      description="Use saved recovery files to recover funds on Bitcoin. The Ark provider is not required. Bitcoin fees and confirmations still apply."
    >
      <div className="action-row">
        <Button
          disabled={busy || running || relays.some((url) => !url)}
          onClick={() => void run("review")}
        >
          Review Bitcoin recovery files
        </Button>
        <Button
          disabled={busy || running || relays.some((url) => !url)}
          onClick={() => void run("discover")}
        >
          Find Bitcoin deposits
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
          automatic conversions. Existing recovery files do not need Ark.
          Recovery of the original Bitcoin deposits requires confirmation that
          their conversion was cancelled.
        </p>
        <p>
          Trade recovery keeps the funds locked under the same contract. It does
          not pay the trade amount to either trader. After an approved release,
          refund or dispute payment, each trader can recover their own outputs.
        </p>
      </Disclosure>
      {busy && (
        <p className="loading-status" role="status">
          Checking Bitcoin recovery…
        </p>
      )}
      {recovery && (
        <div className="recovery-workspace">
          <dl className="value-list">
            <div>
              <dt>Available to spend in your Ark wallet</dt>
              <dd>{balanceKnown ? `${sats(state.availableSats!)} sats` : "Balance unverified"}</dd>
            </div>
          </dl>
          <p className="caption">Trade escrow stays locked. Saved Bitcoin outputs are recovery records and may include funds already spent.</p>
          <p role="status">{recovery.stage}</p>
          {packages.length > 0 && (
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
              <Field label="Saved Bitcoin output">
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
                      · {value.outpoint.slice(0, 8)}…{value.outpoint.slice(-8)}
                    </option>
                  ))}
                </select>
              </Field>
              {output.kind === "escrow" && (
                <Notice tone="caution">
                  This saved output holds {sats(String(output.value))} sats in trade escrow.
                  Recovering it to Bitcoin keeps the trade contract in place. Available to withdraw from this output: 0 sats.
                </Notice>
              )}
              <Disclosure title="Full Bitcoin output ID">
                <code>{output.outpoint}</code>
              </Disclosure>
              {output?.blocked && (
                <Notice tone="danger">{output.blocked}</Notice>
              )}
              {!output.blocked && (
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
                        <dt>Saved sweep fee</dt>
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
                    <h3>Fund Bitcoin network fees</h3>
                    <dl className="value-list">
                      <div><dt>Confirmed Bitcoin available for fees</dt><dd>{recovery.feeBalance ? `${sats(String(recovery.feeBalance.confirmed))} sats` : "Balance unverified"}</dd></div>
                      {!!recovery.feeBalance?.pending && <div><dt>Awaiting confirmation</dt><dd>{sats(String(recovery.feeBalance.pending))} sats</dd></div>}
                      {!!recovery.feeBalance?.reserved && <div><dt>Reserved by saved fee transactions</dt><dd>{sats(String(recovery.feeBalance.reserved))} sats</dd></div>}
                    </dl>
                    {recovery.feeBalance?.confirmed === 0 && (
                      <Notice tone="caution">{recovery.feeBalance.pending ? "Wait for the incoming Bitcoin payment to confirm." : "To prepare a new sponsorship, send Mutinynet Bitcoin on-chain to the fee funding address below."} Then refresh the fee balance.</Notice>
                    )}
                    <Button disabled={busy || running} onClick={() => void run("review")}>Refresh fee balance</Button>

                    <p>
                      Recovery can use confirmed Bitcoin at the address below to
                      pay for parent transactions. The fee limit caps spending.
                      Increasing it adds no funds.
                    </p>
                    {recovery.feeAddress && (
                      <>
                        <p>Bitcoin fee funding address</p>
                        <code aria-label="Bitcoin fee funding address">
                          {recovery.feeAddress}
                        </code>
                        <p className="caption">
                          Current estimate: {recovery.feeRate} sat/vB. Saved
                          sweep bytes and fees remain unchanged.
                        </p>
                      </>
                    )}
                    <Field label="Maximum additional Bitcoin fees (sats)">
                      <input
                        inputMode="numeric"
                        value={maxFee}
                        disabled={busy || running}
                        onChange={(event) => {
                          setMaxFee(event.target.value);
                          setApproved(false);
                        }}
                      />
                    </Field>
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
                          onClick={() => void run("sponsor")}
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
                  <label className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={approved}
                      disabled={busy || running}
                      onChange={(event) => setApproved(event.target.checked)}
                    />
                    I approve this recovery transaction and the maximum network
                    fee shown. A deadline alone does not permit payment of
                    locked trade funds.
                  </label>
                  <div className="action-row">
                    <Button
                      variant="primary"
                      disabled={
                        busy ||
                        running ||
                        !approved ||
                        !output ||
                        ["boarding", "lightning-fragments"].includes(
                          output.kind,
                        ) ||
                        !!output.blocked
                      }
                      onClick={() => void run("execute")}
                    >
                      {output.kind === "escrow" ? "Move locked escrow to Bitcoin" : "Execute saved Bitcoin exit"}
                    </Button>
                  </div>
                </>
              )}
            </>
          )}
          {running && (
            <Button disabled={busy} onClick={() => void run("stop")}>
              Pause Bitcoin recovery
            </Button>
          )}
        </div>
      )}
      {issue && <Notice tone="danger">{issue}</Notice>}
    </Section>
  );
}
