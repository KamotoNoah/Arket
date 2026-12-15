import { useEffect, useId, useState } from "react";
import { ArrowLeft, ChevronRight, Eye, EyeOff, History, Wallet } from "lucide-react";
import { installed, mobileShell } from "../installed";
import { Button, Notice } from "../ui/controls";

export function SetupHeader({ title, step, onBack, busy }: {
  title: string;
  step?: 1 | 2;
  onBack: () => void;
  busy: boolean;
}) {
  return <>
    <div className="setup-header">
      <Button className="icon-button" variant="quiet" aria-label="Back" onClick={onBack} disabled={busy}>
        <ArrowLeft aria-hidden="true" />
      </Button>
      <span>{title}</span>
      {step && <span className="setup-count">Step {step} of 2</span>}
    </div>
    {step && <div aria-hidden="true" className="setup-track">
      <span/><span className={step === 2 ? "reached" : ""}/>
    </div>}
  </>;
}

export function RestoreChoice({ choose }: { choose: (kind: "arket" | "ordinary") => void }) {
  return <>
    <h1>What are you restoring?</h1>
    <p>Choose the option that matches where you used this wallet.</p>
    <div className="restore-choices">
      <Button variant="quiet" data-setup-focus onClick={() => choose("arket")}
        aria-describedby="restore-account-detail" aria-label="Restore an Arket account">
        <History aria-hidden="true"/>
        <span>Restore an Arket account
          <small id="restore-account-detail">Find your funds, saved trades, payments and reservations.</small>
        </span>
        <ChevronRight aria-hidden="true"/>
      </Button>
      <Button variant="quiet" onClick={() => choose("ordinary")}
        aria-describedby="import-wallet-detail" aria-label="Import an ordinary wallet">
        <Wallet aria-hidden="true"/>
        <span>Import an ordinary wallet
          <small id="import-wallet-detail">For a compatible wallet you’ve only used outside Arket. Skips trade recovery.</small>
        </span>
        <ChevronRight aria-hidden="true"/>
      </Button>
    </div>
    <Notice>Used this wallet with Arket before? Restore your Arket account, even if you have no open trades.</Notice>
  </>;
}

export function SetupPassword({ unlock, value, onChange, busy }: {
  unlock: boolean;
  value: string;
  onChange: (password: string) => void;
  busy: boolean;
}) {
  const id = useId(), hint = useId();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!shown) return;
    if (busy) { setShown(false); return; }
    const hide = () => setShown(false);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("arket-hide", hide);
    window.addEventListener("arket-suspend", hide);
    window.addEventListener("arket-lock", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("arket-hide", hide);
      window.removeEventListener("arket-suspend", hide);
      window.removeEventListener("arket-lock", hide);
    };
  }, [shown, busy]);
  return <div className="form-field setup-password">
    <label htmlFor={id}>{unlock ? "Wallet password" : "Choose a wallet password"}</label>
    <div>
      <input id={id} data-setup-focus type={shown && !busy ? "text" : "password"} required
        autoComplete={unlock ? "current-password" : "new-password"}
        autoFocus={unlock && !mobileShell}
        minLength={unlock ? undefined : 12}
        aria-describedby={unlock ? undefined : hint}
        autoCapitalize="none" spellCheck={false} autoCorrect="off"
        onCopy={event => event.preventDefault()} onCut={event => event.preventDefault()}
        disabled={busy} value={value} onChange={event => onChange(event.target.value)} />
      <Button variant="quiet" className="icon-button" aria-controls={id}
        aria-label={shown ? "Hide password" : "Show password"} disabled={busy}
        onClick={() => setShown(!shown)}>
        {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
      </Button>
    </div>
    {!unlock && <small id={hint}>At least 12 characters. This unlocks this {installed ? "device" : "browser"}. Your recovery phrase restores your wallet.</small>}
  </div>;
}
