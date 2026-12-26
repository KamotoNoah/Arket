import {lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type SubmitEvent} from "react";
import {Check, Copy, Eye, EyeOff, Fingerprint, TriangleAlert} from "lucide-react";
import {ConnectionSettings} from "../ConnectionChoice";
import {appVisible,installed,mobileShell} from "../installed";
import {Button,Dialog,Notice} from "../ui/controls";
import {PhraseGrid} from "../ui/PhraseGrid";
import {wallet} from "./client";
import {clearTradeLink,useTradeLink} from "../trade/trade-link";
import {walletStorageMessage,type WalletState} from "./types";
import {SetupHeader, SetupPassword, RestoreChoice} from "./SetupSteps";
import {useDeviceAccess,usePrivatePhrase,useWalletActions} from "./wallet-actions";

const RestorePhrase = lazy(() => import("./RestorePhrase"));

type SetupMode = "choose" | "create" | "restore" | "import" | "words" | "restore-password";

// Keep setup and the optional post-restore notice across the unlock transition.
// The signed-in wallet never receives a password or a recovery phrase.
export function useWalletAccess(state:WalletState,ready:boolean) {
  const link=useTradeLink();
  const tradeLink=link==="updates"?undefined:link;
  const {current,run,feedback,pending,errors,setErrors}=useWalletActions(state);
  const [mode, setMode] = useState<SetupMode>("choose");
  const [restoreKind,setRestoreKind]=useState<"arket"|"ordinary">("arket");
  const [restoredSession,setRestoredSession]=useState<string>();
  const [ordinaryImportConfirmed,setOrdinaryImportConfirmed]=useState(false);
  const setupPanel = useRef<HTMLElement>(null);
  const focusSetup = useRef(false);
  function chooseSetup(next: SetupMode) {
    focusSetup.current = true;
    setVisible(false);
    setPassword("");
    setErrors(old=>({...old,setup:undefined}));
    if(next==="restore"||next==="choose"||next==="import"){
      setPhrase("");
      setOrdinaryImportConfirmed(false);
      if(next!=="import")setRestoreKind("arket");
    }
    setMode(next);
  }
  useLayoutEffect(() => {
    if (!focusSetup.current) return;
    focusSetup.current = false;
    window.scrollTo(0, 0);
    setupPanel.current?.querySelector<HTMLElement>("[data-phrase-grid], [data-setup-focus]")?.focus({ preventScroll: true });
  }, [mode,state.status]);
  const [password, setPassword] = useState(""),
    [phrase, setPhrase] = useState(""),
    [backup, setBackup] = useState("");
  const [saved,setSaved]=useState(false);
  // Only a cold launch into a locked wallet may start a prompt automatically.
  const [enrollment,setEnrollment]=useState<{password:string}>(),[usePassword,setUsePassword]=useState(false);
  const launchPrompt=useRef(true);
  const sensitive=state.status==="backup"||state.status==="locked"||
    state.status==="empty"&&(mode==="words"||mode==="restore-password");
  const {visible,setVisible,phraseCopied,setPhraseCopied,copyPhrase}=usePrivatePhrase(sensitive);
  useEffect(()=>{
    if(!installed)return;
    const clear=()=>{
      launchPrompt.current=false;
      setPassword("");setPhrase("");setEnrollment(undefined);
      setVisible(false);setUsePassword(false);
      setMode(old=>old==="words"||old==="restore-password"?"restore":old);
      setOrdinaryImportConfirmed(false);
    };
    window.addEventListener("arket-lock",clear);
    return ()=>window.removeEventListener("arket-lock",clear);
  },[]);
  const [deviceAccess]=useDeviceAccess(state,ready&&mobileShell&&state.status==="locked");
  const canUnlock=state.status==="locked"&&deviceAccess?.enabled&&deviceAccess.available;
  useEffect(()=>{
    if(state.status!=="loading"&&state.status!=="locked")launchPrompt.current=false;
    if(!launchPrompt.current||!canUnlock||pending.setup||usePassword)return;
    launchPrompt.current=false;
    if(!appVisible()||document.querySelector("dialog[open]"))return;
    void run("setup","Confirm biometrics…",wallet.unlockDeviceVault);
  },[canUnlock,pending.setup,state.status,usePassword]);
  useLayoutEffect(()=>{
    if(state.status!=="locked"&&state.status!=="empty"&&!state.loggingOut)return;
    setEnrollment(undefined);
    setUsePassword(false);
    setBackup("");
    setPassword("");
    setPhrase("");
    setVisible(false);
    setSaved(false);
    setOrdinaryImportConfirmed(false);
    setRestoreKind("arket");
    setRestoredSession(undefined);
    setPhraseCopied(false);
    setMode("choose");
  },[state.status]);
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if(pending.setup)return;
    void run(
      "setup",
      state.status === "locked"
        ? "Unlocking this device…"
        : "Saving your encrypted wallet…",
      async () => {
        if (state.status === "locked") await wallet.unlock(password);
        else if (mode === "restore-password") {
          if(restoreKind==="ordinary"&&!ordinaryImportConfirmed)throw new Error("Confirm that Arket trade recovery is not included.");
          const restored=await wallet.restore(phrase, password,restoreKind==="ordinary");
          if(restoreKind==="arket")setRestoredSession(restored.state?.sessionActor);
        }
        else {
          await wallet.protect(password);
          setBackup("");setVisible(false);
        }
        if(mobileShell&&state.status!=="locked"){
          const offered=password;
          await wallet.deviceVaultStatus().then(value=>{
            if(current.current.status==="unlocked"&&value?.available&&!value.enabled)setEnrollment({password:offered});
          }).catch(()=>{});
        }
        setPassword("");
        setPhrase("");
      },
    );
  }

  if(state.status==="unlocked"){
    return {
      dismissRestore: restoredSession && restoredSession===state.sessionActor ? ()=>setRestoredSession(undefined) : undefined,
      enrollment: enrollment && (
      <Dialog open onClose={()=>setEnrollment(undefined)} title="Use biometric unlock?"
        description="Use this device’s biometrics instead of your password. This never approves payments. Your password still works, and you can remove this in Settings.">
        {errors.biometric&&<Notice tone="caution">{errors.biometric.message}</Notice>}
        <Button variant="primary" disabled={!!pending.biometric} autoFocus onClick={()=>void run("biometric","Confirm biometrics…",async()=>{
          await wallet.enableDeviceVault(enrollment.password);setEnrollment(undefined);
        })}>{pending.biometric?"Confirm biometrics…":"Enable biometric unlock"}</Button>
        <Button variant="quiet" disabled={!!pending.biometric} onClick={()=>setEnrollment(undefined)}>Not now</Button>
      </Dialog>
      ),
    };
  }
  if(state.status==="unavailable"){
    const issue=state.openingIssue;
    return {setup:<div className="onboarding-grid">
      <section className="onboarding-form">
        <h1>{issue==="worker"?"Wallet unavailable":"Wallet storage unavailable"}</h1>
        <p role="alert">{issue==="worker"?"Arket couldn’t start the wallet. Check your connection and retry."
          :issue==="unavailable"&&!installed?"Allow this site to store data and check free space on this device."
          :walletStorageMessage[issue??"unavailable"]}</p>
        <p>Keep your existing {installed?"app":"site"} data. Clearing it could remove your saved wallet.</p>
        <Button variant="primary" onClick={()=>location.reload()}>Retry</Button>
      </section>
    </div>};
  }
  const locked = state.status === "locked";
  const loading = state.status === "loading";
  const signedOut = state.status === "empty" && state.logoutError && installed;
  const backingUp = state.status === "backup" && mode !== "create";
  const step = loading ? "loading" : signedOut ? "signed-out" : locked ? "locked" : backingUp ? "backup" : mode;
  const cover = step === "locked" || step === "choose";
  const openApp=tradeLink&&<a className={locked?"button button-quiet":"button button-primary"}
    href={`arket-trade://open/${tradeLink}`} rel="noreferrer">Open in Arket app</a>;
  const creating = step === "backup" || step === "create";
  const ordinary = restoreKind === "ordinary";
  const biometric = canUnlock && !usePassword;
  const busy = !!pending.setup;
  const progress = <span className="setup-dots setup-dots-button" role="status">
    <i/><i/><i/><span className="sr-only">{pending.setup}</span>
  </span>;

  function back() {
    switch (step) {
      case "backup": focusSetup.current = true; wallet.lock(); break;
      case "restore-password": chooseSetup("words"); break;
      case "words": chooseSetup(ordinary ? "import" : "restore"); break;
      case "import": chooseSetup("restore"); break;
      default: chooseSetup("choose");
    }
  }

  return {setup: (
    <div className={cover ? "onboarding-grid setup-cover" : "onboarding-grid"} data-setup-step={step}>
      {cover && <div className="setup-picture">
        <img src={locked ? "/assets/brand/boat.webp" : "/assets/brand/cover.webp"} alt="" />
      </div>}
      <section ref={setupPanel} className="onboarding-form" aria-label={backingUp ? "Save recovery phrase" : "Wallet setup"}>
        {loading ? (
          <div className="setup-loading" role="status">
            <span className="setup-dots" aria-hidden="true"><i/><i/><i/></span>
            <span className="sr-only">{state.loggingOut ? "Logging out" : "Opening your wallet"}</span>
          </div>
        ) : signedOut ? (
          <>
            <h1>Signed out.</h1>
            <Notice tone="caution">{state.logoutError}</Notice>
            <Button variant="primary" disabled={busy}
              onClick={()=>void run("setup","Opening connection settings…",()=>installed!.invoke("leave_wallet",{}))}>
              Retry connection settings
            </Button>
            {feedback("setup")}
          </>
        ) : step==="choose"&&tradeLink ? (
          <>
            <h1>Open your trade</h1>
            <p>Use the app or the browser where you saved your wallet. You don’t need your recovery phrase.</p>
            <div className="onboarding-actions">
              {openApp}
              <Button variant="quiet" onClick={()=>clearTradeLink(tradeLink)}>Dismiss</Button>
            </div>
          </>
        ) : cover ? (
          <>
            <h1>{locked ? "Welcome back." : <>Trade bitcoin. <br/>Keep your keys.</>}</h1>
            <p>{locked ? installed ? "Unlock the wallet saved on this device." : "Unlock the wallet saved in this browser."
              : "Buy and sell directly with other people, right from your Ark wallet."}</p>
            {state.logoutError && <Notice tone="caution">{state.logoutError}</Notice>}
            {feedback("setup")}
            {locked ? (
              <form className="onboarding-actions" onSubmit={submit}>
                {biometric ? (
                  <Button variant="primary" disabled={busy}
                    onClick={() => void run("setup", "Confirm biometrics…", wallet.unlockDeviceVault)}>
                    {busy ? progress : <><Fingerprint aria-hidden="true"/>Unlock with biometrics</>}
                  </Button>
                ) : (
                  <>
                    <SetupPassword unlock value={password} busy={busy} onChange={value => {
                      if (value) {
                        launchPrompt.current = false;
                        if (mobileShell) setUsePassword(true);
                        wallet.warmUnlock();
                      }
                      setPassword(value);
                    }}/>
                    <Button variant="primary" type="submit" disabled={busy}>{busy ? progress : "Unlock wallet"}</Button>
                  </>
                )}
                {canUnlock && <Button variant="quiet" disabled={busy} onClick={() => {
                  setErrors(old => ({ ...old, setup: undefined }));
                  if (biometric) setUsePassword(true);
                  else void run("setup", "Confirm biometrics…", wallet.unlockDeviceVault);
                }}>
                  {biometric ? "Use wallet password" : "Unlock with biometrics"}
                </Button>}
                {openApp}
              </form>
            ) : (
              <div className="onboarding-actions">
                <Button data-setup-focus variant="primary" disabled={busy} onClick={() => {
                  focusSetup.current = true;
                  void run("setup", "Creating your recovery phrase…", async () => {
                    const reply = await wallet.create();
                    setBackup(reply.phrase!);
                    setSaved(false);
                    setVisible(false);
                    setPhraseCopied(false);
                  });
                }}>{busy ? progress : "Create wallet"}</Button>
                <Button disabled={busy} onClick={() => chooseSetup("restore")}>Restore wallet</Button>
                <a className="setup-guide" href="#help/start/first-trade">How Arket works</a>
              </div>
            )}
            {import.meta.env.MODE==="native" && mobileShell && <ConnectionSettings/>}
          </>
        ) : (
          <>
            <SetupHeader title={creating ? "Create wallet" : step === "restore" ? "Restore wallet" : ordinary ? "Import wallet" : "Restore account"}
              step={backingUp || step === "words" ? 1 : step === "create" || step === "restore-password" ? 2 : undefined}
              onBack={back} busy={busy}/>
            {backingUp ? (
              <>
                <h1>Save your recovery phrase</h1>
                <p>Write down these 12 words in order. Keep them private and offline.</p>
                <p className="setup-warning"><TriangleAlert aria-hidden="true"/>Anyone with these words can spend your Bitcoin.</p>
                <div className="setup-tools">
                  <Button variant="quiet" aria-controls="setup-phrase" aria-pressed={visible} onClick={() => setVisible(!visible)}>
                    {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                    {visible ? "Hide phrase" : "Show phrase"}
                  </Button>
                  <Button variant="quiet" aria-label="Copy recovery phrase" onClick={() => void copyPhrase(backup)}>
                    {phraseCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                    {phraseCopied ? "Copied" : "Copy phrase"}
                  </Button>
                </div>
                <PhraseGrid phrase={backup} revealed={visible} id="setup-phrase" describedBy="setup-phrase-hint" />
                <p className="caption" id="setup-phrase-hint">Your password can’t replace these words. Your wallet is saved {installed ? "on this device" : "in this browser"} after the next step.</p>
                <label className="checkbox-field">
                  <input type="checkbox" checked={saved} onChange={event => setSaved(event.target.checked)} />
                  I saved my recovery phrase
                </label>
                <Button variant="primary" disabled={!saved || busy} onClick={() => chooseSetup("create")}>Continue</Button>
              </>
            ) : step === "restore" ? (
              <RestoreChoice choose={kind => {
                setRestoreKind(kind);
                chooseSetup(kind === "ordinary" ? "import" : "words");
              }}/>
            ) : step === "import" ? (
              <>
                <h1>Import an ordinary wallet</h1>
                <p>Use this only for a compatible wallet you’ve never used in Arket.</p>
                <Notice tone="caution">If you’ve used Arket, restore your account to find trades and sats already committed to them.</Notice>
                <label className="checkbox-field">
                  <input data-setup-focus type="checkbox" checked={ordinaryImportConfirmed}
                    onChange={event => setOrdinaryImportConfirmed(event.target.checked)}/>
                  I understand that Arket trade recovery is not included and old trade reservations may be missing.
                </label>
                <Button variant="primary" disabled={!ordinaryImportConfirmed} onClick={() => chooseSetup("words")}>Continue with import</Button>
                <Button variant="quiet" onClick={() => {
                  setRestoreKind("arket");
                  setOrdinaryImportConfirmed(false);
                  chooseSetup("words");
                }}>Restore an Arket account</Button>
              </>
            ) : step === "words" ? (
              <Suspense fallback={<p role="status">Opening recovery form…</p>}>
                <RestorePhrase initial={phrase} shown={visible} onShow={setVisible} onContinue={value => {
                  setPhrase(value);
                  chooseSetup("restore-password");
                }}/>
              </Suspense>
            ) : (
              <form className="protect-wallet" onSubmit={submit}>
                <h1>Secure this device</h1>
                <p>You’ll need this password to view your recovery phrase.</p>
                <SetupPassword unlock={false} value={password} onChange={setPassword} busy={busy}/>
                {!creating && (ordinary
                  ? <Notice tone="caution">This import skips Arket trade recovery.</Notice>
                  : <Notice>Arket will look for your wallet funds, saved trades and unfinished payments.</Notice>)}
                {feedback("setup")}
                <Button type="submit" variant="primary" disabled={busy || (!creating && ordinary && !ordinaryImportConfirmed)}>
                  {busy ? progress : creating ? "Save and open wallet" : "Restore my wallet"}
                </Button>
              </form>
            )}
          </>
        )}
      </section>
    </div>
  )};
}
