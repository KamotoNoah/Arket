import { useState, useRef, useLayoutEffect, useEffect } from "react";
import { wallet } from "./client";
import type { WalletState } from "./types";
import { sats } from "../protocol";
import { Button, Disclosure, Field, Notice, Section } from "../ui/controls";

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
  const output = recovery?.packages.find(
    (value) => value.outpoint === (selected || recovery.packages[0]?.outpoint),
  );
  async function run(
    action: "review" | "discover" | "prepare" | "sponsor" | "execute" | "stop",
  ) {
    const session = state.sessionActor;
    const isCurrent = () => live.current && current.current === session;
    focusReview.current = action === "review" || action === "discover";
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
          selected || recovery?.packages[0]?.outpoint,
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
          You approve these Bitcoin transactions on this device.
          A different device with active access prevents recovery from starting here.
          Disabling device access cannot revoke a Bitcoin transaction that was already signed.
        </p>
        <p>
          Finding deposits needs Ark and Bitcoin services and pauses new automatic
          conversions. Existing recovery files do not need Ark. Recovery of the
          original Bitcoin deposits requires confirmation that their conversion was cancelled.
        </p>
        <p>
          Trade recovery keeps the funds locked under the same contract.
          It does not pay the trade amount to either trader. After an approved
          release, refund or dispute payment, each trader can recover their own outputs.
        </p>
      </Disclosure>
      {busy && (
        <p className="loading-status" role="status">
          Checking Bitcoin recovery…
        </p>
      )}
      {recovery && (
        <div className="recovery-workspace">
          <p role="status">{recovery.stage}</p>
          <Field label="Saved Bitcoin output">
            <select
              ref={selection}
              value={selected || recovery.packages[0]?.outpoint || ""}
              disabled={busy || running}
              onChange={(event) => {
                setSelected(event.target.value);
                setApproved(false);
              }}
            >
              {recovery.packages.map((value, index) => (
                <option
                  key={value.outpoint + ":" + index}
                  value={value.outpoint}
                >
                  {sats(String(value.value))} sats ·{" "}
                  {value.kind === "escrow"
                    ? "keep trade funds locked"
                    : value.kind === "boarding"
                      ? "original Bitcoin deposit"
                      : value.kind === "lightning-fragments"
                        ? "Lightning fragments"
                        : value.kind === "lightning-claim"
                          ? "Lightning claim"
                          : value.kind === "lightning-refund"
                            ? "Lightning refund"
                            : "return to your wallet"}{" "}
                  · {value.outpoint}
                </option>
              ))}
            </select>
          </Field>
          {output?.blocked && <Notice tone="danger">{output.blocked}</Notice>}
          {output?.kind === "boarding" ? (
            <div className="recovery-step">
              <h3>Prepare deposit recovery</h3>
              <p>
                Check and back up the transaction that returns these funds to your wallet.
                Review its fee before sending it.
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
                Combine the saved payment outputs into one recovery transaction.
                Review its fee after both backups finish.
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
              This claim reveals the payment secret. Arket stops new claims
              close to the refund deadline. The Bitcoin waiting period still applies,
              and the sender may be able to refund the payment first.
            </Notice>
          )}
          {output?.kind === "lightning-refund" && (
            <Notice tone="caution">
              You must wait for the original Bitcoin refund delay.
              This can be longer than a refund through the Ark provider.
            </Notice>
          )}
          <div className="recovery-step">
            <h3>Separate network fees</h3>
            {recovery.feeAddress && (
              <>
                <p>Bitcoin fee funding address</p>
                <code>{recovery.feeAddress}</code>
                <p className="caption">
                  Current estimate: {recovery.feeRate} sat/vB. Saved sweep bytes
                  and fees remain unchanged.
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
              <>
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
                  Preparation reserves funds for the network fee and backs up a fee transaction.
                  It does not send the transaction. You cannot replace or cancel
                  this fee approval yet. A failed request does not free the reserved funds.
                </p>
              </>
            )}
            {!!output?.sponsorships?.length && (
              <div aria-label="Saved fee sponsorships">
                {output.sponsorships.map((value) => (
                  <div className="fee-package" key={value.child}>
                    <dl className="value-list">
                      <div>
                        <dt>Additional fee</dt>
                        <dd>
                          {sats(String(value.fee))} sats · {value.feeRate}{" "}
                          sat/vB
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
            I approve this recovery transaction and the maximum network fee shown.
            A deadline alone does not permit payment of locked trade funds.
          </label>
          <div className="action-row">
            <Button
              variant="primary"
              disabled={
                busy ||
                running ||
                !approved ||
                !output ||
                ["boarding", "lightning-fragments"].includes(output.kind) ||
                !!output.blocked
              }
              onClick={() => void run("execute")}
            >
              Execute saved Bitcoin exit
            </Button>
            {running && (
              <Button disabled={busy} onClick={() => void run("stop")}>
                Pause Bitcoin recovery
              </Button>
            )}
          </div>
        </div>
      )}
      {(error || recovery?.error) && (
        <Notice tone="danger">{error || recovery?.error}</Notice>
      )}
    </Section>
  );
}
