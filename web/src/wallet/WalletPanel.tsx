import {missingSats,type FundingRequest} from "../trade/funding-request";
import {CopyOutpoint} from "../ui/CopyOutpoint";
import {WalletSigningReview} from "./WalletSigningReview";
import {ConnectionSettings} from "../ConnectionChoice";
import {HelpMenu} from "../help/HelpMenu";
import {InstalledSettings} from "../ui/InstalledSettings";
import {appVisible,installed,mobileShell,copyPrivate} from "../installed";
import {BackupDetails} from "./BackupStatus";
import {recoveryMessage,RecoveryFailure,FinancialPending} from "./types";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Bell,
  ChevronDown,
  ChevronRight,
  Fingerprint,
  TriangleAlert,
  Cloud,
  Globe,
  LockKeyhole,
  SlidersHorizontal,
  Wrench,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  Copy,
  LogOut,
  RefreshCw,
  Eye,
  EyeOff,
  KeyRound,
} from "lucide-react";
import { wallet, reconciling, type DeviceVaultAccess } from "./client";
import {formatLockMinutes,lockOptions,readLockMinutes,type LockMinutes} from "./reload-session";
import type { WalletState } from "./types";
import { sats, paymentAmount, type Trade } from "../protocol";
import {
  Button,
  Dialog,
  Disclosure,
  Field,
  HelpTip,
  Notice,
  Section,
  Tabs,
} from "../ui/controls";

import { BitcoinWithdrawal } from "./BitcoinWithdrawal";
import type {PaymentDestination} from "./destination";
import { DefaultReceiveCode, ReceiveCode, ReceiveFeedback } from "./ReceiveCode";
import {LightningReceipt,LightningReceiveDetails,LightningSendDetails} from "./LightningReceipt";
import {LnurlPayment} from "./LnurlPayment";
import {RecipientField} from "./RecipientField";
import {PaymentFunds} from "./PaymentFunds";
import {usePaymentInput} from "./usePaymentInput";
import { RestorePhrase } from "./RestorePhrase";
import { SetupHeader, SetupPassword, RestoreChoice } from "./SetupSteps";
import { PhraseGrid } from "../ui/PhraseGrid";
import { HomeBalance, HomeMarket } from "./Home";
type Scope =
  | "deposits"
  | "delegation"
  | "saleFunding"
  | "setup"
  | "wallet"
  | "services"
  | "device"
  | "biometric"
  | "financial"
  | "send"
  | "receive"
  | "lnurl"
  | "phrase";
type Rail = "ark" | "bitcoin" | "lightning";
type SetupMode = "choose" | "create" | "restore" | "import" | "words" | "restore-password";
const exitOutputCount = (count: number) => `${count} ${count === 1 ? "output" : "outputs"}`;
const enablingSaleFunding = "Enabling automatic funding…";
export const settingsLabels = {
  recovery: "Backup & recovery", lock: "Wallet lock", wallet: "Wallet settings",
  telegram: "Telegram alerts",
  connection: "Connection", advanced: "Advanced tools",
} as const;
export type SettingsSection = "menu" | keyof typeof settingsLabels;
const settingsGroups = [
  {title:"Security",items:["recovery","lock"]},
  {title:"General",items:["wallet","telegram","connection","advanced"]},
] as const;
const settingsIcons = {
  recovery: Cloud, lock: LockKeyhole, wallet: SlidersHorizontal,
  telegram: Bell, connection: Globe, advanced: Wrench,
};
const settingsHints = {
  recovery: "Recovery phrase, trade and payment backups",
  wallet: "Sell offers and offline renewal",
  telegram: "Trade notifications on Telegram",
  connection: "Direct or Tor",
  advanced: "Payment recovery, unilateral exit and diagnostics",
};

const BitcoinRecovery = lazy(() => import("./BitcoinRecovery").then(module => ({default: module.BitcoinRecovery})));
const TelegramSettings = lazy(() => import("./TelegramSettings"));

export function WalletPanel({
  state,
  hideAmounts,
  onToggleAmounts,
  view,
  onWallet,
  onSettings,
  settingsSection: settingsTab = "menu",
  onMarket,
  onCreateOffer,
  topUp, onTopUp,
  liveTrades = [],
  priorities,
  publicOffers = [],
  actorFor,
  pendingTrade,
  onOpenTrade,
  onAllTrades,
}: {
  state: WalletState;
  hideAmounts: boolean;
  onToggleAmounts: () => void;
  view: "wallet" | "settings" | undefined;
  onWallet?:()=>void;
  onSettings: (section?:SettingsSection) => void;
  settingsSection?: SettingsSection;
  onMarket: (direction: "buy" | "sell") => void;
  onCreateOffer?: () => void;
  topUp?: FundingRequest;
  onTopUp?: (value?:FundingRequest)=>void;
  liveTrades?: Trade[];
  priorities?: ReadonlyMap<string,import("../trade/attention").Attention>;
  publicOffers?: Trade[];
  actorFor?: (trade: Trade) => string | undefined;
  pendingTrade?: Trade;
  onOpenTrade?: (trade: Trade) => void;
  onAllTrades?: () => void;
}) {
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
    [backup, setBackup] = useState(""),
    [revealed, setRevealed] = useState("");
  const [visible, setVisible] = useState(false),
    [saved, setSaved] = useState(false),
    [reveal, setReveal] = useState(false),
    [phraseCopied, setPhraseCopied] = useState(false);
  async function copyPhrase(phraseText:string){
    try{
      await copyPrivate(phraseText.trim().replace(/\s+/g," "));
      setPhraseCopied(true);
      window.setTimeout(()=>setPhraseCopied(false),2000);
    }catch{setPhraseCopied(false);}
  }
  const [pending, setPending] = useState<Partial<Record<Scope, string>>>({}),
    [errors, setErrors] = useState<Partial<Record<Scope, Error>>>({});
  const [deviceAccess,setDeviceAccess]=useState<DeviceVaultAccess>();
  // Only a cold launch into a locked wallet may start a prompt automatically.
  const [enrollment,setEnrollment]=useState<{password:string}>(),[usePassword,setUsePassword]=useState(false);
  const launchPrompt=useRef(true);
  const [enableFromSettings,setEnableFromSettings]=useState(false);
  const sensitive=state.status==="backup"||state.status==="locked"||
    state.status==="empty"&&(mode==="words"||mode==="restore-password")||reveal||!!revealed;
  useLayoutEffect(()=>{
    if(!sensitive)return;
    void installed?.invoke("protect_screen",{active:true}).catch(()=>{});
    const hide=()=>setVisible(false);
    const cover=()=>{if(document.hidden)hide();};
    const copy=(event:ClipboardEvent)=>{
      if(!installed||event.defaultPrevented)return;
      const selection=window.getSelection();
      const region=document.querySelector("[data-phrase-grid][data-revealed]");
      // A selection can start outside the grid. Never copy a password field.
      if(!region||!selection?.containsNode(region,true)||selection.isCollapsed)return;
      event.preventDefault();
      void copyPrivate(selection.toString()).catch(()=>setPhraseCopied(false));
    };
    document.addEventListener("copy",copy);
    document.addEventListener("visibilitychange",cover);
    window.addEventListener("arket-hide",hide);
    window.addEventListener("arket-suspend",hide);
    return ()=>{
      document.removeEventListener("copy",copy);
      document.removeEventListener("visibilitychange",cover);
      window.removeEventListener("arket-hide",hide);
      window.removeEventListener("arket-suspend",hide);
      void installed?.invoke("protect_screen",{active:false}).catch(()=>{});
    };
  },[sensitive]);
  useEffect(()=>{
    if(!installed)return;
    const clear=()=>{
      launchPrompt.current=false;
      setPassword("");setPhrase("");setEnrollment(undefined);setEnableFromSettings(false);
      setVisible(false);setRevealed("");setReveal(false);setUsePassword(false);
      setMode(old=>old==="words"||old==="restore-password"?"restore":old);
      setOrdinaryImportConfirmed(false);
    };
    window.addEventListener("arket-lock",clear);
    return ()=>window.removeEventListener("arket-lock",clear);
  },[]);
  const showDeviceAccess=mobileShell&&(state.status==="locked"||view==="settings"&&settingsTab==="lock");
  useEffect(()=>{
    let current=true;
    setDeviceAccess(undefined);
    if(!showDeviceAccess)return;
    const refresh=()=>void wallet.deviceVaultStatus().then(value=>{if(current)setDeviceAccess(value);}).catch(()=>{});
    refresh();
    if(state.status==="unlocked")window.addEventListener("arket-wake",refresh);
    return ()=>{current=false;window.removeEventListener("arket-wake",refresh);};
  },[showDeviceAccess,state.status,state.sessionActor]);
  const canUnlock=state.status==="locked"&&deviceAccess?.enabled&&deviceAccess.available;
  useEffect(()=>{
    if(state.status!=="loading"&&state.status!=="locked")launchPrompt.current=false;
    if(!launchPrompt.current||!canUnlock||pending.setup||usePassword)return;
    launchPrompt.current=false;
    if(!appVisible()||document.querySelector("dialog[open]"))return;
    void run("setup","Confirm biometrics…",wallet.unlockDeviceVault);
  },[canUnlock,pending.setup,state.status,usePassword]);
  const [receive, setReceive] = useState(false),
    [receiveRail, setReceiveRail] = useState<Rail | "default">("default"),
    [enteredReceiveAmount, setLightningAmount] = useState<string>(),
    [receiveInvoiceID, setReceiveInvoiceID] = useState<string>();
  useEffect(()=>{
    if(!receive||!state.connected||!state.boardingEnabled)return;
    wallet.receiveView(true);
    return ()=>wallet.receiveView(false);
  },[receive,state.connected,state.boardingEnabled,state.sessionActor]);
  const remaining=topUp?missingSats(BigInt(topUp.required),state.availableSats):0n;
  // A partial credit can reduce the suggested request. Never increase it
  // automatically, override a manual amount or change an issued invoice.
  const lightningAmount=enteredReceiveAmount??(topUp?
    remaining>0n&&remaining<BigInt(topUp.amount)?String(remaining):topUp.amount:"");
  const [receiver,setReceiver]=useState<{account:typeof state.accountID; actor:typeof state.sessionActor; url:string}>();
  const lnurl=receiver && receiver.account===state.accountID && receiver.actor===state.sessionActor ? receiver.url : undefined;
  const receiveOpening = useRef(0);
  function resetReceiveInvoice() {
    receiveOpening.current++;
    setReceiveInvoiceID(undefined);
    setLightningAmount(undefined);
  }
  const [conversionOpen,setConversionOpen]=useState(false);
  const [logoutOpen,setLogoutOpen]=useState(false),[logoutBackedUp,setLogoutBackedUp]=useState(false);
  function closeLogout(){setLogoutOpen(false);setLogoutBackedUp(false);}
  const receivingContent=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    if(receive)receivingContent.current?.querySelector<HTMLElement>("h3")?.focus();
  },[conversionOpen]);
  const [receiptID,setReceiptID]=useState<string>();
  useEffect(()=>setReceiptID(undefined),[view,state.accountID,state.sessionActor]);
  const [send, setSend] = useState(false),
    [selectedRail, setSendRail] = useState<Rail>(),
    [recipient, setRecipient] = useState(""),
    [enteredAmount, setAmount] = useState("");
  const sendEntry=useRef<HTMLDivElement>(null);
  const [parsedDestination,setParsedDestination]=useState<{raw:string;own?:string;account?:string;session?:string;choices:PaymentDestination[];error?:string}>();
  useEffect(()=>{
    let current=true;
    if(!recipient){setParsedDestination(undefined);return;}
    // The existing SDK worker parses locally; no second SDK/session or
    // network lookup is needed to recognize a destination.
    void wallet.destination(recipient).then(reply=>{
      if(current){
        setParsedDestination({raw:recipient,own:state.address,account:state.accountID,session:state.sessionActor,choices:reply.destinations??[]});
        setDestinationError("");
      }
    },error=>{
      if(current)setParsedDestination({raw:recipient,own:state.address,account:state.accountID,session:state.sessionActor,choices:[],
        error:error instanceof Error?error.message:"Check the payment destination."});
    });
    return ()=>{current=false;};
  },[recipient,state.address,state.accountID,state.sessionActor,state.connected]);
  const destinationMatchesDraft=parsedDestination?.raw===recipient&&
    parsedDestination.account===state.accountID&&parsedDestination.session===state.sessionActor;
  const destinationCurrent=destinationMatchesDraft&&parsedDestination.own===state.address;
  // Keep the same draft controls mounted during HD-address validation. These
  // display choices grant no approval until the fresh result arrives.
  const newLightning=state.lightningEnabled===true;
  const receiveInvoice=receiveInvoiceID && state.lightning?.id===receiveInvoiceID ? state.lightning : undefined;
  // Only this opening's invoice can replace a QR. Other credits belong to
  // the wallet and leave the active request and any amount draft intact.
  const invoicePaid=receiveInvoice?.phase==="claiming"||receiveInvoice?.phase==="ready";
  const showInvoice=receiveRail==="lightning"||receiveRail==="default"&&invoicePaid;
  const destinationChoices=destinationMatchesDraft?parsedDestination.choices:[];
  // A saved outcome remains readable after invoice expiry or an address refresh.
  // This comparison grants no approval; canPay still requires fresh validation.
  const invoiceDraft=recipient.trim().replace(/^lightning:/i,"");
  const bitcoinReceiptDraft=/^bitcoin:/i.test(invoiceDraft)&&state.lightningSend?.invoice ? invoiceDraft : undefined;
  const [parsedReceipt,setParsedReceipt]=useState<{draft:string;invoice:string}>();
  useEffect(()=>{
    if(!bitcoinReceiptDraft)return;
    let current=true;
    void import("@arkade-os/sdk").then(({BIP21})=>{
      const invoice=BIP21.parse(bitcoinReceiptDraft).params.lightning;
      if(current)setParsedReceipt({draft:bitcoinReceiptDraft,invoice:typeof invoice==="string"?invoice:""});
    }).catch(()=>{if(current)setParsedReceipt({draft:bitcoinReceiptDraft,invoice:""});});
    return ()=>{current=false;};
  },[bitcoinReceiptDraft]);
  // A unified request contains the LNURL. Its quote has a different, newly
  // issued invoice, so match the selected destination against the saved target.
  const lightningAddress=destinationChoices.find(choice=>choice.rail==="lightning")?.address??
    (parsedReceipt?.draft===invoiceDraft?parsedReceipt.invoice:invoiceDraft);
  const selectedLightningReceipt=(state.lightningSend?.target===lightningAddress||
    state.lightningSend?.invoice?.toLowerCase()===lightningAddress.toLowerCase())?state.lightningSend:undefined;
  const savedLightningReceipt=!!selectedLightningReceipt?.id;
  // Keep saved approvals and the unsupported-invoice explanation reachable,
  // but don't offer a new Lightning route in a mixed payment request.
  const destinations=newLightning||savedLightningReceipt?destinationChoices:destinationChoices.filter(choice=>choice.rail!=="lightning");
  const unavailableInvoice=!newLightning&&!savedLightningReceipt&&destinations.length===0&&destinationChoices.some(choice=>choice.rail==="lightning");
  const sendRail=selectedLightningReceipt?.funding||(!newLightning&&savedLightningReceipt)||unavailableInvoice?"lightning":destinations.length===1?destinations[0].rail:selectedRail??"ark";
  const choiceRequired=destinations.length>1&&!selectedRail;
  const amount=destinations.find(choice=>choice.rail===sendRail)?.amount??enteredAmount;
  let amountIssue="";
  if(amount){try{paymentAmount(amount);}catch(error){amountIssue=(error as Error).message;}}
  const [destinationError,setDestinationError]=useState("");
  const [imported,setImported]=useState("");
  const [review, setReview] = useState(false),
    [previousPayment, setPreviousPayment] = useState<string>();
  const destination=destinations.find(choice=>choice.rail===sendRail);
  const reviewing=review&&!!destination;
  useLayoutEffect(()=>{
    // A review grants no consent across wallet/session or HD-address changes.
    // Keep the draft; parsing will enable a fresh review in this session.
    setReview(false);
    setDestinationError("");
  },[state.accountID,state.sessionActor,state.address]);
  const [relayAddresses,setRelayAddresses]=useState(state.relays??["",""]);
  const [showBitcoinRecovery, setShowBitcoinRecovery] = useState(false);
  const selectedRelays=relayAddresses.map(url=>url.trim()).filter(Boolean);
  const current = useRef(state);
  current.current = state;
  const revealRequest = useRef<symbol | undefined>(undefined);
  useEffect(() => {
    if (state.status !== "unlocked") return;
    void wallet.prepare();
    const online = () => {
      if (current.current.status === "unlocked") void wallet.prepare();
    };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, [state.sessionActor, state.status]);
  const uiMarks = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (state.status !== "locked" && state.status !== "empty" && !state.loggingOut) return;
    revealRequest.current = undefined;
    setReceiver(undefined);
    setEnrollment(undefined);setEnableFromSettings(false);setUsePassword(false);
    setBackup("");
    setRevealed("");
    setPassword("");
    setPhrase("");
    setVisible(false);
    setReveal(false);
    setSaved(false);
    setOrdinaryImportConfirmed(false);
    setRestoreKind("arket");
    setRestoredSession(undefined);
    setPhraseCopied(false);
    setReceive(false);
    resetReceiveInvoice();
    setConversionOpen(false);
    setSend(false);
    setReceiptID(undefined);
    setImported("");setRecipient("");setAmount("");setParsedDestination(undefined);setSendRail(undefined);setReview(false);setPreviousPayment(undefined);
    closeLogout();
    if(state.loggingOut||state.status==="empty")setMode("choose");
    setPending({});
    setErrors({});
  }, [state.status]);
  useLayoutEffect(() => {
    setRelayAddresses(state.relays??["",""]);
  }, [state.relays?.[0], state.relays?.[1], state.relays?.[2]]);
  useLayoutEffect(() => {
    if (!state.accountID) return;
    for (const [id, phase] of [
      [state.lightning?.id, state.lightning?.phase],
      [state.lightningSend?.id, state.lightningSend?.phase],
    ]) {
      if (
        !id ||
        !phase ||
        !["collecting", "claiming", "ready", "paid", "refunded"].includes(phase)
      )
        continue;
      const key = id + ":" + phase;
      if (uiMarks.current.has(key)) continue;
      uiMarks.current.add(key);
      const account = state.accountID,
        at = Date.now();
      void import("./recovery-store").then(({ timingMark }) =>
        timingMark(account, id, "Lightning UI " + phase, at),
      );
    }
  }, [
    state.accountID,
    state.lightning?.id,
    state.lightning?.phase,
    state.lightningSend?.id,
    state.lightningSend?.phase,
  ]);
  const captureClaim = !!state.writer?.owned && !state.writer.leaseExpired;
  const otherDeviceActive = !!state.writer && !state.writer.owned && !state.writer.leaseExpired;
  const [lockMinutes,setLockMinutes]=useState(readLockMinutes);
  const [lockSettingsError,setLockSettingsError]=useState("");
  const recoveryIssue=state.recoveryIssue;
  const recoveryTitle=recoveryIssue?{
    check_failed:"Backup check interrupted",
    bitcoin_unavailable:"Bitcoin verification is paused",
    unavailable:"A recovery service is unavailable",
    incomplete:"Recovery records are incomplete",
    invalid:"Recovery records need investigation",
    unresolved:"A saved operation has an unknown outcome",
    authority:"Check device access",
  }[recoveryIssue.kind]:"Wallet connection paused";
  const savedPaymentPending = !!state.writer?.activeOperation || !!state.financialRecovery?.unresolved;
  const pendingKind = state.financialRecovery?.pending?.kind;
  const takeUpdates=Object.values(state.tradeFeedback??{}).filter(row=>
    row.takeRecovery&&(row.pending||row.id===state.tradeProgress?.id&&row.takeRecovery==="returned"));
  const savedWalletPaymentPending = savedPaymentPending && pendingKind!=="trade";
  const settlingTransfer = !!state.withdrawal?.id&&["running","paused"].includes(state.withdrawal.phase)||
    !!state.lightningSend?.funding&&!["paid","refunded"].includes(state.lightningSend.phase);
  const retainedBatch = ["renewal","withdrawal","boarding"].includes(pendingKind??"");
  const pendingName = pendingKind === "renewal" ? "renewal" : pendingKind === "withdrawal" ? "Bitcoin withdrawal" : pendingKind === "boarding" ? "Bitcoin conversion" : "operation";
  const renewalRunning = pendingKind === "renewal" && state.renewal?.phase === "running";
  const pendingTitle = pendingKind === "renewal"
    ? renewalRunning ? "Renewing your wallet funds" : "Waiting for renewal confirmation"
    : pendingKind === "withdrawal" ? "Waiting for withdrawal confirmation"
    : pendingKind === "boarding" ? "Waiting for conversion confirmation"
    : "Waiting for the saved action's result";
  const pendingExplanation = renewalRunning
    ? state.renewal!.stage + ". Wait for renewal to finish before sending another payment."
    : "The provider has not confirmed whether this action completed or was cancelled. Its funds remain reserved.";
  const conversionActive=!!state.conversion&&(state.conversion.phase!=="completed"||!!state.conversion.pending?.length);
  const recoveryNeedsRecords=state.marketRecoveryRequired&&["incomplete","invalid","unresolved"].includes(state.preparation?.issue?.kind??"");
  const canSend =
    state.connected && !state.ordinaryCheckNeeded && !state.marketRecoveryRequired &&
    state.renewal?.phase !== "running" &&
    state.withdrawal?.phase !== "running" &&
    BigInt(state.availableSats ?? "0") > 0n;
  const walletTotal=state.totalSats??state.availableSats;
  const canPreviewLightning=newLightning&&state.connected&&walletTotal==="0"&&!state.ordinaryCheckNeeded&&!state.marketRecoveryRequired;
  const canOpenSend=canSend||canPreviewLightning||state.connected&&state.marketRecoveryRequired&&BigInt(walletTotal??"0")>0n;
  const hasTrades = liveTrades.length > 0 || publicOffers.length > 0;
  function accountRecovery(){
    const paused=state.preparation?.phase==="paused";
    return <section className="form-stack" aria-label="Account recovery">
      <div className="loading-status" role="status">
        {!paused&&<RefreshCw className="pending-icon" aria-hidden="true"/>}
        <span>{paused?"Account recovery needs attention":"Getting your wallet ready…"}</span>
      </div>
      <p>{paused?state.preparation!.message:"Restoring saved trade records before allowing their funds to be spent. You can keep browsing."}</p>
      {paused&&<>
        {state.preparation?.issue?.service&&<Disclosure title="Service details"><p>Service: {state.preparation.issue.service}</p></Disclosure>}
        <Button variant="primary" onClick={()=>{
          void wallet.prepare(true);
        }}>Retry account recovery</Button>
        {recoveryNeedsRecords&&<Button variant="quiet" onClick={()=>{setReceive(false);setSend(false);onSettings("recovery");}}>Recovery options</Button>}
      </>}
    </section>;
  }
  async function run(
    scope: Scope,
    label: string,
    action: () => Promise<unknown>,
  ) {
    const account = state.accountID;
    const session = state.sessionActor;
    const isCurrent = () =>
      current.current.accountID === account &&
      current.current.sessionActor === session;
    setPending((old) => ({ ...old, [scope]: label }));
    setErrors((old) => ({ ...old, [scope]: undefined }));
    try {
      await action();
    } catch (error) {
      if (isCurrent())
        setErrors((old) => ({
          ...old,
          [scope]:
            error instanceof Error
              ? error
              : new Error(
                  "This action could not be completed. Its saved records are still on this device.",
                ),
        }));
    } finally {
      if (isCurrent() || scope === "setup")
        setPending((old) => ({ ...old, [scope]: undefined }));
    }
  }
  function savedOperationAction(){
    if(pendingKind==="withdrawal"&&state.withdrawal?.id)return <Button onClick={()=>openSend("bitcoin")}>Review saved withdrawal</Button>;
    const operation=state.writer?.operationID;
    if(!operation)return <Button onClick={()=>onSettings("advanced")}>View details</Button>;
    const resume=!retainedBatch&&!otherDeviceActive&&!!state.recoveryVerified;
    return <Button disabled={!!pending.device} onClick={()=>void run("device",resume?"Continuing the saved action…":"Checking the saved action…",
      ()=>wallet.writer(resume?"resume":state.recoveryVerified?"reconcile":"status",operation))}>
      {resume?"Resume saved action":"Check progress"}
    </Button>;
  }
  function openConversion(reviewOther=false){
    setConversionOpen(true);setReceiveRail("bitcoin");setReceive(true);
    setErrors(old=>({...old,receive:undefined}));
    if(state.receivingEnabled&&(reviewOther||!state.conversion||["needs_review","completed"].includes(state.conversion.phase)||state.conversion.phase==="paused"&&!state.conversion.id))
      void run("receive","Checking this Bitcoin conversion…",()=>wallet.conversion("review"));
  }
  function openSavedConversion(id:string){
    setConversionOpen(true);setReceiveRail("bitcoin");setReceive(true);
    void run("receive","Opening the saved conversion…",async()=>{
      if(state.conversion?.phase==="review"||state.conversion?.phase==="needs_review")await wallet.conversion("cancel");
      await wallet.conversion("inspect",id);
      receivingContent.current?.querySelector<HTMLElement>("h3")?.focus();
    });
  }
  function closeConversion(){
    if(conversionOpen&&(!state.conversion||["review","needs_review"].includes(state.conversion.phase)))
      void run("receive","Closing this review…",()=>wallet.conversion("cancel"));
    setConversionOpen(false);
  }
  function feedback(scope: Scope) {
    const error = errors[scope];
    return (
      <>
        {pending[scope] && scope !== "setup" ? (
          <p className="loading-status" role="status">
            <RefreshCw className="pending-icon" aria-hidden="true" />
            {pending[scope]}
          </p>
        ) : null}
        {error && !(scope==="services"&&error instanceof RecoveryFailure&&state.recoveryIssue?.kind===error.issue.kind&&state.recoveryIssue.service===error.issue.service) && (
          <Notice
            tone={reconciling(error) ? "caution" : "danger"}
            role={reconciling(error) ? "status" : "alert"}
          >
            {reconciling(error)
              ? error.message
              : error.message}
          </Notice>
        )}
      </>
    );
  }
  function submit(event: FormEvent) {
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
            if(value?.available&&!value.enabled)setEnrollment({password:offered});
          }).catch(()=>{});
        }
        setPassword("");
        setPhrase("");
      },
    );
  }
  function readDestination(raw:string) {
    setImported("");
    setRecipient(raw);
    setReview(false);
    setDestinationError("");
    setSendRail(undefined);
  }
  function chosenDestination(){
    if(!destinationCurrent)throw new Error("Checking the payment destination. Try again in a moment.");
    if(choiceRequired)throw new Error("Choose how to pay this request before reviewing.");
    if(!destination)throw new Error(parsedDestination?.raw===recipient?parsedDestination.error??"Choose a payment method.":"Checking the payment destination. Try again in a moment.");
    return destination;
  }
  function closePhrase() {
    revealRequest.current = undefined;
    setRevealed("");
    setReveal(false);
    setVisible(false);
    setPassword("");
    setErrors((old) => ({ ...old, phrase: undefined }));
  }
  function openSend(rail?: Rail) {
    setPreviousPayment(state.payment?.id);
    if(rail==="ark"&&state.payment)readDestination(state.payment.address);
    if(rail==="bitcoin"&&(state.withdrawal?.review?.address||state.withdrawal?.address))readDestination(state.withdrawal.review?.address??state.withdrawal.address!);
    if(rail==="lightning"&&state.lightningSend?.invoice)readDestination(state.lightningSend.invoice);
    if(rail)setSendRail(rail);
    setDestinationError("");
    setReview(false);
    setSend(true);
  }
  function openReceive(){
    setReceiptID(undefined);
    resetReceiveInvoice();
    setErrors(old=>({...old,receive:undefined}));
    setReceiveRail("default");
    setConversionOpen(false);
    setReceive(true);
    const opening=receiveOpening.current;
    void run("receive", "Preparing your QR code…", async () => {
      const connected = state.connected ? state : (await wallet.connect()).state;
      if(opening!==receiveOpening.current)return;
      if(connected?.boardingEnabled && connected.receivingEnabled !== false && !connected.receiving?.address)
        await wallet.receiveBitcoin();
      if(!topUp&&!lnurl && connected?.lightningEnabled && !connected.marketRecoveryRequired && opening===receiveOpening.current)
        void run("lnurl","Getting your Lightning QR code…",()=>loadLnurl(opening));
    });
  }
  useLayoutEffect(()=>{
    if(!topUp)return;
    openReceive();
    return ()=>{resetReceiveInvoice();setConversionOpen(false);setReceive(false);};
  },[topUp]);
  useEffect(()=>{
    if(!topUp||!state.connected||state.availableSats===undefined||remaining||pending.receive||
       conversionOpen&&state.conversion?.phase!=="completed")return;
    onTopUp?.({...topUp,funded:true});
  },[topUp,remaining,pending.receive,conversionOpen,state.conversion?.phase,state.connected,state.availableSats,onTopUp]);
  function closeReceive(){
    closeConversion();
    resetReceiveInvoice();
    setReceive(false);
    if(topUp)onTopUp?.();
  }
  usePaymentInput(state.status==="unlocked"?state.sessionActor:undefined,!!state.address&&state.connected&&
    !state.ordinaryCheckNeeded&&!state.ordinaryOutcomeUnknown&&!pending.send&&!pending.receive&&!savedWalletPaymentPending&&
    !settlingTransfer&&(!state.payment||state.payment.observed),
    ()=>send&&!review&&!recipient&&!enteredAmount&&!pending.send&&!!sendEntry.current?.closest("dialog[open]")&&
      document.querySelectorAll("dialog[open], :popover-open").length===1,
    (route,input)=>{
      if(view!=="wallet")onWallet?.();
      if(route==="receive"){if(!pending.receive)openReceive();return;}
      if(!canOpenSend&&!input)return;
      openSend();
      if(!input)return;
      setAmount("");setParsedDestination(undefined);
      readDestination(input.text??"");
      setImported(input.text??"");
      if(input.error)setDestinationError(input.error);
    });
  useEffect(()=>{
    if(imported&&recipient===imported&&destinationCurrent&&parsedDestination?.error)setDestinationError(parsedDestination.error);
  },[imported,recipient,destinationCurrent,parsedDestination]);
  function createInvoice(){
    if(state.marketRecoveryRequired)return;
    const opening=receiveOpening.current;
    void run("receive","Creating your Lightning invoice…",async()=>{
      const reply=await wallet.receiveLightning(lightningAmount);
      if(receiveOpening.current!==opening)return;
      if(!reply.lightningInvoiceID)
        throw new Error(reply.state?.lightning?.error??"Could not create a Lightning invoice.");
      setReceiveInvoiceID(reply.lightningInvoiceID);
    });
  }
  async function loadLnurl(opening:number){
    const reply=await wallet.receiveLightning(undefined,undefined,true);
    if(receiveOpening.current===opening && reply.receiverLnurl)setReceiver({account:state.accountID,actor:state.sessionActor,url:reply.receiverLnurl});
  }
  useEffect(()=>{
    if(import.meta.env.MODE==="native" || state.status!=="unlocked" || !navigator.storage?.persist)return;
    void (async()=>{
      try{
        const key="arket.storage-persistence-requested";
        if(localStorage.getItem(key))return;
        localStorage.setItem(key,"1");
        if(!await navigator.storage.persisted())await navigator.storage.persist();
      }catch{ /* Browser storage permission is optional. */ }
    })();
  },[state.status]);
  const boardingAddress=state.boardingEnabled && state.receivingEnabled ? state.receiving?.address : undefined;
  const rails = [
    { value: "default" as const, label: "Unified" },
    { value: "ark" as const, label: "Ark" },
    ...(state.boardingEnabled
      ? [{ value: "bitcoin" as const, label: "Bitcoin" }]
      : []),
    ...(state.lightningEnabled
      ? [{ value: "lightning" as const, label: "Lightning" }]
      : []),
  ];
  if (state.status !== "unlocked") {
    const locked = state.status === "locked";
    const loading = state.status === "loading";
    const signedOut = state.status === "empty" && state.logoutError && installed;
    const backingUp = state.status === "backup" && mode !== "create";
    const step = loading ? "loading" : signedOut ? "signed-out" : locked ? "locked" : backingUp ? "backup" : mode;
    const cover = step === "locked" || step === "choose";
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

    return (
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
          ) : cover ? (
            <>
              <h1>{locked ? "Welcome back." : "A Market on the Ark"}</h1>
              <p>{locked ? installed ? "Unlock the wallet saved on this device." : "Unlock the wallet saved in this browser."
                : <>Buy and sell Bitcoin directly with people. <span>You hold the keys.</span></>}</p>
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
                </div>
              )}
              {mobileShell && <ConnectionSettings/>}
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
                <RestorePhrase initial={phrase} shown={visible} onShow={setVisible} onContinue={value => {
                  setPhrase(value);
                  chooseSetup("restore-password");
                }}/>
              ) : (
                <form className="protect-wallet" onSubmit={submit}>
                  <h1>Secure this device</h1>
                  <p>Choose a password to unlock this wallet here. Keep it safe so you can view your recovery phrase later.</p>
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
    );
  }
  return (
    <>
      <div hidden={view !== "wallet"} className="wallet-overview" data-has-trades={hasTrades}>
        <div className="home-wallet">
        <HomeBalance state={state} hideAmounts={hideAmounts} onToggle={onToggleAmounts}
          savedPaymentPending={savedPaymentPending} pendingName={pendingName}>
          <div className="action-row">
            <Button
              variant={canSend ? "primary" : "secondary"}
              disabled={!canOpenSend || !!pending.send}
              onClick={() => openSend()}
            >
              <ArrowUpRight aria-hidden="true" />
              Send
            </Button>
            <Button
              variant={canSend ? "secondary" : "primary"}
              disabled={!!pending.receive}
              onClick={()=>openReceive()}
            >
              <ArrowDownLeft aria-hidden="true" />
              Receive
            </Button>
          </div>
        </HomeBalance>
        {restoredSession && restoredSession===state.sessionActor && state.connected &&
          state.preparation?.phase==="ready" && !state.discoveryRequired && !state.marketRecoveryRequired &&
          <div className="wallet-security-line restore-arrival">
            <span role="status">Wallet restored</span>
            <Button variant="quiet" onClick={()=>setRestoredSession(undefined)}>Dismiss</Button>
          </div>}
        {state.marketRecoveryRequired && <section className="home-recovery" aria-label="Trade recovery">
          <h2>{state.preparation?.phase === "paused" ? "Account recovery needs attention" : "Checking trade records"}</h2>
          <p>{state.preparation?.phase === "paused" ? state.preparation.message : "You can browse while Arket checks saved trades, payments and reservations. Keep your old device until you’ve checked them."}</p>
          <Button variant="quiet" onClick={() => onSettings("recovery")}>View recovery details <ChevronRight aria-hidden="true" /></Button>
        </section>}
        {!(state.ordinaryCheckNeeded&&errors.wallet instanceof FinancialPending)&&feedback("wallet")}
        {!send&&!(state.ordinaryCheckNeeded&&errors.send instanceof FinancialPending)&&feedback("send")}
        {!state.marketRecoveryRequired&&(state.preparation?.phase==="paused"||conversionActive||!savedPaymentPending&&(state.renewal?.phase==="running"||state.renewal?.phase==="paused"))&&<div className="wallet-security-line" role="status">
          <div>
          {state.preparation?.phase==="paused" ? state.preparation.message : state.conversion&&state.conversion.phase!=="completed"?"Bitcoin conversion · "+(state.conversion.phase==="needs_review"||state.conversion.phase==="review"?"Your fee approval is needed":state.conversion.phase==="running"?"In progress":"Paused"):state.renewal?.stage}
          {state.preparation?.issue?.service&&<Disclosure title="Service details"><p>Service: {state.preparation.issue.service}</p></Disclosure>}
          </div>
          {state.preparation?.phase==="paused"&&<Button variant="quiet" onClick={()=>void wallet.prepare(true)}>
            {state.discoveryRequired?"Retry discovery":"Retry connection"}
          </Button>}
          {state.preparation?.phase!=="paused"&&conversionActive&&<Button variant="quiet" onClick={()=>state.conversion!.phase==="completed"?openSavedConversion(state.conversion!.pending![0].id):openConversion()}>
            {state.conversion!.phase==="completed"?"View saved conversions":state.conversion!.phase==="needs_review"||state.conversion!.phase==="review"?"Review conversion":"View conversion details"}
          </Button>}
          {state.preparation?.phase!=="paused"&&!conversionActive&&state.renewal?.phase==="paused"&&!savedPaymentPending&&
            (state.renewal.reason==="outcome"?<Button variant="quiet" onClick={()=>onSettings("advanced")}>View details</Button>:
              <Button variant="quiet" disabled={!!pending.wallet} onClick={()=>void run("wallet","Checking renewal…",()=>wallet.renew())}>Retry renewal</Button>)}
        </div>}
        {state.inputBindingsKnown===false&&<Notice tone="caution" title="An unfinished payment needs its original records">
          <p>Arket cannot identify which funds this unfinished payment used. Keep this browser's records. Sending is paused. You can still receive Bitcoin and view your balance.</p>
          <Button onClick={()=>onSettings("advanced")}>View details</Button>
        </Notice>}
        {state.ordinaryCheckNeeded&&state.inputBindingsKnown!==false&&<Notice tone="caution" title={state.ordinaryOutcomeUnknown?"Waiting for payment confirmation":"Payment needs checking"}>
          <p>{state.ordinaryOutcomeUnknown?"The wallet cannot identify which funds the earlier payment used. Spending is paused until the provider confirms its outcome.":"Check whether the previous payment completed before sending a replacement."}</p>
          {state.ordinaryOutcomeUnknown?<Button onClick={()=>onSettings("advanced")}>View details</Button>:
            <Button disabled={!!pending.wallet} onClick={()=>void run("wallet","Checking pending wallet payments…",()=>wallet.recoverOrdinary())}>Check pending payments</Button>}
        </Notice>}
        {savedWalletPaymentPending && (
          <Notice tone="caution" title={pendingTitle}>
            <p>{pendingExplanation}</p>
            {otherDeviceActive&&<p>This action is active on another device.</p>}
            {savedOperationAction()}
            {feedback("device")}
          </Notice>
        )}
        {state.payment && (
          <PaymentSummary
            title={state.payment.observed ? "Bitcoin sent" : "Payment saved"}
            status={
              <>
                {hideAmounts ? "•••••" : sats(state.payment.amount)} sats ·{" "}
                {state.payment.observed
                  ? "Payment complete in Ark"
                  : "Waiting for confirmation"}
                {state.payment.backupPending
                  ? " · completion backup pending"
                  : ""}
              </>
            }
            action="View payment"
            onOpen={() => {
              openSend("ark");
              setPreviousPayment(undefined);
            }}
          />
        )}
        {state.withdrawal?.id && (
          <PaymentSummary
            title="Bitcoin withdrawal"
            status={state.withdrawal.stage}
            action="View withdrawal"
            onOpen={() => openSend("bitcoin")}
          />
        )}
        {state.lightningSend?.id && (
          <PaymentSummary
            title="Lightning payment"
            status={state.lightningSend.stage}
            action={receiptID===state.lightningSend.id?"Close Lightning details":"View Lightning payment"}
            onOpen={() => setReceiptID(previous=>previous===state.lightningSend!.id?undefined:state.lightningSend!.id)}
          >
          {view==="wallet"&&receiptID===state.lightningSend.id&&<LightningReceipt id={receiptID!} state={state}
            onClose={()=>setReceiptID(undefined)} onSettings={()=>{setReceiptID(undefined);onSettings("recovery");}}/>}
          </PaymentSummary>
        )}
        {view === "wallet" && takeUpdates.map(row => (
          <div key={row.id} className="wallet-security-line" role="status">{row.stage}</div>
        ))}
        </div>
        {view === "wallet" && (
          <HomeMarket onMarket={onMarket} onCreateOffer={onCreateOffer} onOpenTrade={onOpenTrade} onAllTrades={onAllTrades}
            liveTrades={liveTrades} publicOffers={publicOffers} actorFor={actorFor} priorities={priorities} hideAmounts={hideAmounts}
            showGuide={walletTotal === "0" && state.connected && !state.marketRecoveryRequired && !state.discoveryRequired &&
              !savedPaymentPending && !conversionActive && !BigInt(state.receiving?.pendingSats ?? "0")} />
        )}
      </div>
      <div hidden={view !== "settings"} className="settings-page">
        {settingsTab!=="menu"&&<Button variant="quiet" className="settings-back" onClick={()=>onSettings("menu")}><ArrowLeft aria-hidden="true"/> Settings</Button>}
        <header className="page-title">
          <h1>{settingsTab==="menu"?"Settings":settingsLabels[settingsTab]}</h1>
          {view==="settings" && settingsTab==="menu" && <HelpMenu/>}
        </header>
        {settingsTab==="menu"&&<nav aria-label="Settings sections">
          {settingsGroups.map(({title,items})=><section className="settings-menu" key={title}>
            <h2>{title}</h2>
            {items.filter(id=>id!=="connection"||mobileShell).map(id=>{
              const Icon=settingsIcons[id];
              const hint=id==="lock"
                ? lockMinutes===0 ? formatLockMinutes(lockMinutes) : `After ${formatLockMinutes(lockMinutes)} of inactivity`
                : settingsHints[id];
              return <button key={id} type="button" aria-label={settingsLabels[id]}
                aria-describedby={`settings-hint-${id}`} onClick={()=>onSettings(id)}>
                <Icon aria-hidden="true"/>
                <span><strong>{settingsLabels[id]}</strong><small id={`settings-hint-${id}`}>{hint}</small></span>
                <ChevronRight aria-hidden="true"/>
              </button>;
            })}
          </section>)}
        </nav>}
        <div className="settings-content">
        {view==="settings"&&settingsTab==="telegram"&&<Suspense fallback={<p role="status">Loading Telegram alerts…</p>}>
          <TelegramSettings key={state.sessionActor}/>
        </Suspense>}
        {settingsTab==="wallet"&&<>
        <Section title="Sell offers" description="Applies to new fixed-amount sell offers from this wallet on this device.">
          <label className="checkbox-field">
            <input type="checkbox" checked={pending.saleFunding?pending.saleFunding===enablingSaleFunding:!!state.automaticSaleFunding} disabled={!!pending.saleFunding}
              aria-describedby="sale-funding-help" onChange={event=>{
                const enabled=event.target.checked;
                void run("saleFunding",enabled?enablingSaleFunding:"Disabling automatic funding…",()=>wallet.setAutomaticSaleFunding(enabled));
              }}/>
            Fund sales automatically
          </label>
          {feedback("saleFunding")}
          <p id="sale-funding-help" className="caption">When you publish, your wallet reserves the sale amount so you can’t spend it elsewhere. When a buyer accepts, your unlocked wallet can move it into escrow. You still confirm payment and release Bitcoin yourself.</p>
        </Section>
        {installed&&<InstalledSettings/>}
        <Section title="Offline renewal" description="Allow Arkade to renew eligible funds while your wallet is closed."
          help="Arkade can renew these funds only back to your wallet. It does not receive your keys. Funds reserved for trades or unfinished payments are excluded.">
          <label className="checkbox-field">
            <input type="checkbox" checked={pending.delegation==="Enabling offline renewal…"||pending.delegation!=="Pausing offline renewal…"&&state.delegationEnabled!==false} disabled={!!pending.delegation}
              onChange={event=>{const enabled=event.target.checked;void run("delegation",enabled?"Enabling offline renewal…":"Pausing offline renewal…",()=>wallet.delegation(enabled));}}/>
            Allow offline renewal
          </label>
          {feedback("delegation")}
          {state.delegationEnabled&&state.executorURL&&<Button disabled={!!pending.delegation} onClick={()=>void run("delegation","Checking offline renewal…",()=>wallet.retryDelegation())}>Check offline renewal</Button>}
          <p className="caption">Funds received at an address watched by the service can renew offline. Keep your wallet open for the next renewal of other funds.</p>
          <Disclosure title="How offline renewal works">
            <p>The service can renew eligible funds back to the same wallet contract without your keys. Trade escrow has its own renewal process.</p>
            <p>Turning this off stops new registrations. Deposits already covered keep their original renewal terms.</p>
            {state.executorURL&&<p className="caption">Service: {state.executorURL}</p>}
          </Disclosure>
        </Section>
        {state.boardingEnabled&&<Section title="Bitcoin receiving" description="Convert incoming Bitcoin into spendable Ark funds while this wallet is open.">
          <Button disabled={!!pending.receive} onClick={()=>void run("receive",state.receivingEnabled?"Pausing conversion…":"Resuming conversion…",()=>wallet.receiveBitcoin(!state.receivingEnabled))}>
            {state.receivingEnabled?"Pause automatic conversion":"Resume automatic conversion"}
          </Button>{feedback("receive")}
        </Section>}
        </>}
        {settingsTab==="advanced"&&<>
        <Section
          title="Payment recovery"
          description="Check unfinished payments before sending a replacement."
        >
          <Button disabled={!!pending.wallet} onClick={()=>void run("wallet","Checking wallet connection…",()=>wallet.connect())}>Reconnect wallet</Button>
          {feedback("wallet")}
          {pendingKind==="trade"&&<div className="wallet-security-line" role="status">
            <span>A saved trade still has reserved funds.</span>
            {pendingTrade&&onOpenTrade?<Button variant="quiet" onClick={()=>onOpenTrade(pendingTrade)}>Open trade</Button>:onAllTrades&&<Button variant="quiet" onClick={onAllTrades}>View trades</Button>}
          </div>}
          {(savedWalletPaymentPending || state.ordinaryOutcomeUnknown)&&<Notice tone="caution" title={savedWalletPaymentPending?pendingTitle:"Provider confirmation needed"}>
            {savedWalletPaymentPending&&<p>{pendingExplanation}</p>}
            {otherDeviceActive&&savedWalletPaymentPending&&<p>This action is active on another device.</p>}
            {savedWalletPaymentPending&&savedOperationAction()}
            {feedback("device")}
            {state.ordinaryOutcomeUnknown&&<p>Keep this browser’s wallet records while you wait for payment confirmation. You can still receive Bitcoin.</p>}
          </Notice>}
          <p>Your Ark funds renew without a fee while this wallet is open. Funds reserved for payments or trades are excluded.</p>
          {!savedPaymentPending && state.renewal?.phase==="paused"&&!conversionActive&&<Notice tone="caution">{state.renewal.stage}</Notice>}
          {state.conversion&&state.conversion.phase!=="completed"&&<div className="form-stack"><p>{state.conversion.stage}</p><Button onClick={()=>openConversion()}>View Bitcoin conversion</Button></div>}
          <Disclosure title="Payment recovery details">
          <p>
            {state.financialRecovery
              ? `${state.financialRecovery.unresolved} unresolved operations · ${state.financialRecovery.exitTargets} exit collection targets`
              : "Verify recovery backups to check for unfinished financial work."}
          </p>
          {!!state.financialRecovery?.backupPending && (
            <p>
              {state.financialRecovery.backupPending} Bitcoin observed ·
              completion backup pending
            </p>
          )}
          {state.exitRecovery && (
            <div className="diagnostic-lines">
              <p>
                Backed up for unilateral exit · {exitOutputCount(state.exitRecovery.backedUp)}
              </p>
              {!!state.exitRecovery.pending && (
                <p>
                  Saved for unilateral exit · {exitOutputCount(state.exitRecovery.pending)} · backup pending
                </p>
              )}
              {!!state.exitRecovery.missing && (
                <p>
                  Unilateral exit records needed · {exitOutputCount(state.exitRecovery.missing)}
                  {state.exitRecovery.retrying?" · retrying in the background":state.exitRecovery.collecting?
                    " · preparing in the background":" · waiting for the wallet to be idle"}
                </p>
              )}
            </div>
          )}
          {!savedPaymentPending && state.renewal && state.renewal.phase!=="paused" && (
            <p role="status">
              {state.renewal.stage}
              {state.renewal.error ? `: ${state.renewal.error}` : ""}
            </p>
          )}
          <div className="action-row">
            <Button
              disabled={
                !!pending.financial ||
                !state.connected ||
                state.marketRecoveryRequired ||
                state.ordinaryCheckNeeded ||
                state.renewal?.phase === "running"
              }
              onClick={() =>
                void run("financial", "Checking renewal…", () =>
                  wallet.renew(),
                )
              }
            >
              Renew expiring Ark funds
            </Button>
            <Button
              disabled={
                !!pending.financial || !state.recoveryVerified
              }
              onClick={() =>
                void run(
                  "financial",
                  "Preparing unilateral exit…",
                  () => wallet.prepareExits(),
                )
              }
            >
              Prepare unilateral exit
            </Button>
          </div>
          <Button
            disabled={!!pending.financial}
            onClick={() =>
              void run("financial", "Discovering wallet addresses…", () =>
                wallet.discover(true),
              )
            }
          >
            {state.discoveryVerified
              ? "Check wallet discovery ↻"
              : "Discover existing funds"}
          </Button>
          <Disclosure title="Escrow-preserving packages">
            <Field label="Prepare escrow recovery from saved trade terms">
              <input
                type="file"
                accept="application/json,.json"
                disabled={
                  !!pending.financial ||
                  !state.recoveryVerified
                }
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  void run(
                    "financial",
                    "Verifying and saving escrow recovery…",
                    async () => {
                      if (file.size > 4000)
                        throw new Error("Recovery exit terms are too large.");
                      let request;
                      try {
                        request = JSON.parse(await file.text());
                      } catch {
                        throw new Error(
                          "Recovery exit terms are not valid JSON.",
                        );
                      }
                      await wallet.prepareTradeExit(request);
                    },
                  );
                }}
              />
            </Field>
            {state.savedTradeExit && (
              <p>Escrow-preserving recovery saved on both backups.</p>
            )}
            <p className="caption">
              Recovery preserves the same escrow on Bitcoin. It does not
              permit payment of the locked trade amount to either trader.
            </p>
          </Disclosure>
          </Disclosure>
        </Section>
        {feedback("financial")}
        {showBitcoinRecovery || state.bitcoinRecovery
          ? <Suspense fallback={<p role="status">Opening unilateral exit…</p>}><BitcoinRecovery state={state} relays={selectedRelays} /></Suspense>
          : <Section title="Unilateral exit" label="Exit options" description="Review saved exit records and Bitcoin fees if the Ark provider is unavailable.">
              <Button onClick={() => setShowBitcoinRecovery(true)}>Open unilateral exit</Button>
            </Section>}
        <Section title="Bitcoin onchain deposits" label="Bitcoin onchain deposits"
          description="Look for Bitcoin sent to your Ark deposit addresses before it was converted to Ark. Scanning pauses automatic conversion.">
          <Button disabled={!!pending.deposits || state.bitcoinRecovery?.phase==="running" || state.bitcoinRecovery?.phase==="waiting"}
            onClick={()=>void run("deposits","Checking your Bitcoin deposit addresses…",async()=>{
              const session=state.sessionActor;
              await wallet.receiveBitcoin(false);
              if(current.current.sessionActor!==session)return;
              let incomplete=false;
              try{await wallet.discover();}
              catch(error){if(!(error instanceof Error)||!error.message.includes("discovery is incomplete"))throw error;incomplete=true;}
              if(current.current.sessionActor!==session)return;
              await wallet.bitcoinRecovery("review",selectedRelays);
              if(current.current.sessionActor!==session)return;
              setShowBitcoinRecovery(true);
              if(incomplete)throw new Error("Some deposit addresses could not be checked. Available recovery records are shown above. You can scan again later.");
            })}>Find Bitcoin deposits</Button>
          {feedback("deposits")}
        </Section>
        <Section
          title="Device access for saved operations"
          help="This setting controls which device can continue saved operations and unilateral exits. It does not enable or disable ordinary wallet payments. Switching devices keeps the saved records."
        >
          <p role="status">
            {state.writer?.activeOperation
              ? `Your saved ${pendingName} must be resolved before switching devices.`
              : state.writer?.leaseExpired && state.writer.owned
                ? "This device's access to saved operations expired. Enable it to continue those operations."
                : state.writer?.owned
                  ? "This device can continue saved operations and unilateral exits."
                  : state.writer
                    ? "Another device may control these saved operations. Check before enabling this device."
                    : "This access applies to saved operations and unilateral exits. Ordinary wallet payments do not need it."}
          </p>
          {!state.writer?.activeOperation&&<div className="action-row">
            {captureClaim?<Button disabled={!!pending.device} onClick={()=>void run("device","Disabling saved-operation access…",()=>wallet.writer("release"))}>Disable saved-operation access</Button>:
              <Button disabled={!!pending.device||!state.recoveryVerified} onClick={()=>void run("device",otherDeviceActive?"Checking saved-operation access…":"Enabling this device…",()=>wallet.writer(otherDeviceActive?"status":"claim"))}>
                {otherDeviceActive?"Check again":"Enable saved-operation access"}
              </Button>}
          </div>}
          {state.writer?.activeOperation && state.withdrawal?.id && (
            <Notice tone="caution">
              <p>{state.withdrawal.stage}</p>
              <Button variant="quiet" onClick={() => openSend("bitcoin")}>
                Review saved withdrawal
              </Button>
            </Notice>
          )}
          {state.writer?.activeOperation&&!state.withdrawal?.id&&!retainedBatch&&<Button variant="primary" disabled={!!pending.device||!state.recoveryVerified}
            onClick={()=>void run("device","Continuing the saved action…",()=>wallet.writer("resume"))}>Resume on this browser</Button>}
          <Disclosure title="Device and saved-operation details">
            <p className="caption">Wallet {state.accountID?.slice(0,12)} · Platform {globalThis.location.origin}</p>
            {state.financialRecovery?.pending&&<p className="caption">Saved operation {state.financialRecovery.pending.id.slice(0,12)}</p>}
            <Button disabled={!!pending.device} onClick={()=>void run("device","Checking device status…",()=>wallet.writer("status"))}>Check device status</Button>
            {state.writer?.activeOperation&&<div className="action-row">
              <Button disabled={!!pending.device} onClick={()=>void run("device","Checking the completed transfer…",()=>wallet.writer("reconcile"))}>Check completion</Button>
              {!retainedBatch&&<Button variant="quiet" disabled={!!pending.device} onClick={()=>void run("device","Checking unused authorization…",()=>wallet.writer("cancel"))}>Cancel unused authorization</Button>}
            </div>}
          <p className="caption">
            Saved-operation access expires after two idle minutes. Reserved funds stay reserved until the outcome is confirmed. Set the wallet lock timer in Preferences.
          </p>
          </Disclosure>
        </Section>
        {feedback("device")}
        <Section title="Diagnostics"><a href="?diagnostics=1">Start a performance recording</a></Section>
        </>}
        {settingsTab==="recovery"&&<>
        <Section
          title="Recovery phrase"
          description={`Use your password to reveal the words saved ${installed?"on this device":"in this browser"}.`}
        >
          <Button disabled={!!pending.phrase} onClick={() => setReveal(true)}>
            <KeyRound aria-hidden="true" />
            View recovery phrase
          </Button>
        </Section>
        <Section
          title="Trade & payment backups"
          help="Arket saves encrypted copies with independent backup services. Trades also save recovery records with the trade service. Checking a backup does not mean that a full account restore has finished."
          label="Trade & payment backups"
        >
          <BackupDetails status={state.backupSync} admitted={!state.marketRecoveryRequired} onRetry={()=>{void wallet.retryBackups().catch(()=>{});}}/>
          <p className="caption" data-backup-audit={state.recoveryVerified?"complete":"unchecked"}>{state.recoveryVerified?"Backup archive check complete. Account admission is checked separately.":"Backup archive not checked in this session."}</p>
          {state.marketRecoveryRequired&&accountRecovery()}
          {state.recoveryIssue&&<Notice tone="caution" title={recoveryTitle} role={errors.services instanceof RecoveryFailure?"alert":"status"}>
            <p>{recoveryMessage(state.recoveryIssue)}</p>
            {state.recoveryIssue.service&&<Disclosure title="Service details"><p>Service: {state.recoveryIssue.service}</p></Disclosure>}
          </Notice>}
          <div className="action-row">
            {!state.recoveryVerified&&<Button disabled={!!pending.services} onClick={()=>void run("services","Checking your backups…",()=>wallet.recovery(state.relays??selectedRelays))}>Check backups again</Button>}
            <div className="help-label"><Button disabled={!!pending.services||!relayAddresses[0]||!relayAddresses[1]} onClick={()=>void run("services","Reading saved unilateral exit records…",()=>wallet.exportExits(selectedRelays))}>Download unilateral exit records</Button><HelpTip label="Unilateral exit records download">Download a compressed copy of your verified unilateral exit records, including past outputs. Extract the JSON to inspect it. When you start a unilateral exit, the wallet checks which outputs you can spend and the current Bitcoin fees.</HelpTip></div>
          </div>
          <Disclosure title="Advanced recovery service addresses">
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void run("services", "Verifying selected recovery services…", () =>
                wallet.recovery(selectedRelays),
              );
            }}
          >
            <div className="form-stack">
              {[0,1,2].map(index=><Field key={index} label={`Backup service address ${index+1}${index===2?" (optional)":""}`}>
                <input type="url" value={relayAddresses[index]??""}
                  onChange={event=>setRelayAddresses(previous=>[0,1,2].map(position=>position===index?event.target.value:previous[position]??""))}
                  required={index<2} autoCapitalize="none" spellCheck={false} placeholder="wss://relay.example" />
              </Field>)}
            </div>
            <p className="caption">
              These locations are selected automatically for a new wallet. Saved addresses stay selected when you reopen this wallet. Keep them with your recovery phrase.
              Use the original addresses to restore a backup. To replace a service, keep at least one original
              service selected. Arket copies and checks the records at every selected service before saving
              the new addresses. Replacing a service does not confirm an unfinished payment.
            </p>
            <div className="action-row">
              <Button
                type="submit"
                variant="primary"
                disabled={!!pending.services}
              >
                Check recovery backups
              </Button>

            </div>
          </form>
          </Disclosure>
          {!!state.recoveryLocations?.filter(url=>!state.relays?.includes(url)).length&&<Disclosure title="Previous recovery locations">
            <p className="caption">Keep these backup addresses with your recovery phrase. Your records are still saved there.</p>
            {state.recoveryLocations.filter(url=>!state.relays?.includes(url)).map(url=><p key={url} className="caption">{url}</p>)}
          </Disclosure>}
          {feedback("services")}
        </Section>
        </>}
        {settingsTab==="connection"&&<>
        <Section title="Connection">
          {mobileShell&&<ConnectionSettings/>}
        </Section>
        </>}
        {settingsTab==="lock"&&<>
        <Section title="Automatic lock" label="Wallet lock" description="Choose when to lock your wallet after inactivity.">
          <Field label="Lock after">
            <select value={lockMinutes} onChange={event=>{
              const value=Number(event.target.value) as LockMinutes;
              try{wallet.setLockMinutes(value);setLockMinutes(value);setLockSettingsError("");}
              catch{setLockSettingsError("Could not save the lock time on this browser.");}
            }}>
              {lockOptions.map(value=><option key={value} value={value}>{formatLockMinutes(value)}</option>)}
            </select>
          </Field>
          <p className="caption">{mobileShell?"Locking your device or restarting the app also locks the wallet.":installed?"Locking your computer also locks the wallet.":"Reopening or reloading within this time continues your unlocked session until you lock it."}</p>
          {lockSettingsError&&<Notice tone="caution">{lockSettingsError}</Notice>}
          <Button onClick={()=>wallet.lock()}><LockKeyhole aria-hidden="true"/> Lock now</Button>
        </Section>
        {deviceAccess&&(deviceAccess.available||deviceAccess.enabled||deviceAccess.noneEnrolled)&&(
          <Section title="Biometric unlock" description="Unlock the saved wallet with this device’s biometrics. This does not approve payments. Your wallet password still works.">
            {deviceAccess.enabled&&<Button variant="quiet" disabled={!!pending.biometric} onClick={()=>void run("biometric","Removing biometric access…",async()=>{
              await wallet.disableDeviceVault(); setDeviceAccess(await wallet.deviceVaultStatus());
            })}>Remove biometric unlock</Button>}
            {deviceAccess.noneEnrolled&&!deviceAccess.enabled&&<Button variant="quiet" disabled={!!pending.biometric} onClick={()=>void run("biometric","Opening device settings…",wallet.enrollDeviceVault)}>Set up device biometrics</Button>}
            {!deviceAccess.enabled&&deviceAccess.available&&<Button variant="quiet" onClick={()=>setEnableFromSettings(true)}>Enable biometric unlock</Button>}
            {errors.biometric&&<Notice tone="caution">{errors.biometric.message}</Notice>}
          </Section>
        )}
        <section className="settings-group" aria-label="Wallet session">
          <h2>Saved sign-in</h2>
          <p>Make sure your recovery phrase is stored offline before removing this sign-in.</p>
          <Button onClick={()=>{setLogoutBackedUp(false);setLogoutOpen(true);}}>
            <LogOut aria-hidden="true"/> Remove saved sign-in
          </Button>
        </section>
        </>}
        </div>
      </div>
      <Dialog open={enableFromSettings&&state.status==="unlocked"} onClose={()=>{setEnableFromSettings(false);setPassword("");}} title="Enable biometric unlock">
        <form className="stack" onSubmit={event=>{
          event.preventDefault();
          void run("biometric","Confirm biometrics…",async()=>{
            const credential=password;
            setPassword("");
            await wallet.enableDeviceVault(credential);
            setEnableFromSettings(false);
            setDeviceAccess(await wallet.deviceVaultStatus());
          });
        }}>
          <Field label="Wallet password"><input type="password" autoFocus autoComplete="current-password" required value={password} onChange={event=>setPassword(event.target.value)}/></Field>
          {errors.biometric&&<Notice tone="caution">{errors.biometric.message}</Notice>}
          <Button type="submit" variant="primary" disabled={!!pending.biometric}>{pending.biometric||"Confirm with biometrics"}</Button>
        </form>
      </Dialog>
      <Dialog open={!!enrollment&&state.status==="unlocked"} onClose={()=>setEnrollment(undefined)} title="Use biometric unlock?"
        description="Use this device’s biometrics instead of your password. This never approves payments. Your password still works, and you can remove this in Settings.">
        {errors.biometric&&<Notice tone="caution">{errors.biometric.message}</Notice>}
        <Button variant="primary" disabled={!!pending.biometric} autoFocus onClick={()=>void run("biometric","Confirm biometrics…",async()=>{
          await wallet.enableDeviceVault(enrollment!.password);setEnrollment(undefined);setDeviceAccess(await wallet.deviceVaultStatus());
        })}>{pending.biometric?"Confirm biometrics…":"Enable biometric unlock"}</Button>
        <Button variant="quiet" disabled={!!pending.biometric} onClick={()=>setEnrollment(undefined)}>Not now</Button>
      </Dialog>
      <Dialog open={logoutOpen&&view==="settings"} onClose={closeLogout} title="Remove saved sign-in"
        description="Make sure you have a private copy of your recovery phrase."
        footer={<div className="action-row">
          <Button onClick={closeLogout}>Cancel</Button>
          <Button variant="primary" disabled={!logoutBackedUp} onClick={()=>{void wallet.logout().catch(()=>{});}}>Remove saved sign-in</Button>
        </div>}>
        <p>This removes your saved sign-in from this {installed?"device":"browser"}. You'll need your recovery phrase to sign in again.</p>
        <p className="caption">Saved payment and trade recovery records stay {installed?"on this device":"in this browser"}.</p>
        <label className="checkbox-field">
          <input type="checkbox" checked={logoutBackedUp} onChange={event=>setLogoutBackedUp(event.target.checked)}/>
          My recovery phrase is safely backed up.
        </label>
      </Dialog>
      <Dialog
        open={receive}
        onClose={closeReceive}
        title={conversionOpen?"Bitcoin conversion":"Receive Bitcoin"}
        description={conversionOpen?"Convert confirmed Bitcoin deposits into Ark funds you can spend.":topUp&&<>
          {remaining>0n?`${sats(String(remaining))} more spendable sats needed.`:"Checking your balance…"}
          {topUp.action==="match"?" This offer stays open to other traders.":""} You’ll review before locking funds.
        </>}
        focusSelector="[data-dialog-heading]"
      >
        {receiveRail==="bitcoin"&&conversionOpen?<section ref={receivingContent} className="receive-content" aria-label="Bitcoin conversion" data-conversion-phase={state.conversion?.phase??"loading"}>
          <h3 tabIndex={-1}>{state.conversion?.phase==="completed"?"Bitcoin conversion completed":state.conversion?.phase==="running"?"Converting your Bitcoin":state.conversion?.phase==="paused"?"Bitcoin conversion paused":"Convert Bitcoin into Ark"}</h3>
          <p role="status">{state.conversion?.stage??"Checking your confirmed Bitcoin deposits and the current fee…"}</p>
          {state.conversion?.review&&<>
            {state.conversion.phase==="review"?<WalletSigningReview inputs={state.conversion.review.inputs} inputLabel="Bitcoin inputs" effect="Convert Bitcoin into Ark" outputs={[{label:"Your Ark wallet",amount:state.conversion.review.net,person:{label:"You"}},{label:"Conversion fee",amount:state.conversion.review.fee}]}/>:<>
              <p className="context-label">You receive in this wallet</p>
              <strong className="amount-medium">{sats(state.conversion.review.net)} <small>sats</small></strong>
              <dl className="value-list"><div><dt>Bitcoin deposits</dt><dd>{sats(state.conversion.review.gross)} sats</dd></div><div><dt>Conversion fee</dt><dd>{sats(state.conversion.review.fee)} sats</dd></div></dl>
            </>}
            {state.conversion.phase==="review"&&<p className="caption">The fee is deducted from these deposits. Review valid until {new Date(state.conversion.review.expiresAt!).toLocaleTimeString()}; changed terms need your approval again.</p>}
            <Disclosure title="Batch details">
              <p>Ark destination in this wallet</p><code>{state.conversion.review.address}</code>
              <p>Bitcoin inputs</p>
              {state.conversion.review.inputs.map(input=><div key={input.outpoint}><CopyOutpoint outpoint={input.outpoint} label="Bitcoin input"/><p className="caption">{sats(input.value)} sats</p></div>)}
              {state.conversion.id&&<div><p className="caption">Saved operation</p><code>{state.conversion.id}</code></div>}
            </Disclosure>
          </>}
          {state.conversion?.error&&<Notice tone="caution">{state.conversion.error}</Notice>}
          {state.conversion?.phase==="review"&&state.conversion.review&&state.receivingEnabled&&<Button variant="primary" disabled={!!pending.receive}
            onClick={()=>void run("receive","Starting your approved conversion…",()=>wallet.conversion("send",state.conversion!.review!.id))}>
            Approve {sats(state.conversion.review.fee)}-sat fee &amp; convert
          </Button>}
          {state.receivingEnabled&&(!state.conversion||state.conversion.phase==="needs_review"||state.conversion.phase==="paused"&&!state.conversion.id)&&
            <Button variant="primary" disabled={!!pending.receive} onClick={()=>openConversion()}>{errors.receive||state.conversion?.phase==="paused"?"Review again":"Review conversion"}</Button>}
          {state.receivingEnabled&&state.conversion?.phase==="paused"&&state.conversion.id&&<>
            <p>Other deposits can be converted separately. This saved conversion stays protected.</p>
            <Button variant="primary" disabled={!!pending.receive} onClick={()=>openConversion(true)}>Review other deposits</Button>
          </>}
          {!!state.conversion?.pending?.some(value=>value.id!==state.conversion?.id)&&<Disclosure title="Saved conversions">
            {state.conversion.pending.filter(value=>value.id!==state.conversion?.id).map(value=><div key={value.id} className="action-row">
              <span>{sats(value.gross)} sats</span>
              <Button variant="quiet" disabled={!!pending.receive||state.conversion?.phase==="running"} aria-label={`View saved conversion of ${sats(value.gross)} sats`} onClick={()=>openSavedConversion(value.id)}>View details</Button>
            </div>)}
          </Disclosure>}
          {!state.receivingEnabled&&<p>Automatic conversion is paused. <Button disabled={!!pending.receive} onClick={()=>void run("receive","Resuming conversion…",async()=>{
            await wallet.receiveBitcoin(true);if(!state.conversion?.id)await wallet.conversion("review");
          })}>Resume conversion</Button></p>}
          <Button variant="quiet" onClick={()=>state.conversion?.phase==="running"?closeReceive():closeConversion()}>{state.conversion?.phase==="running"?"Keep browsing":"Back to receiving"}</Button>
        </section>:<section
          ref={receivingContent}
          className="receive-content"
          aria-label="Receiving details"
          data-receive-panel
        >
          <h3 className={receiveRail==="default"?"sr-only":undefined} tabIndex={-1}>
            {receiveRail === "default" ? "Scan or share" : receiveRail === "ark"
              ? "Receive with Ark"
              : receiveRail === "bitcoin"
                ? "Receive Bitcoin into Ark"
                : "Receive with Lightning"}
          </h3>
          {receive&&<ReceiveFeedback key={state.accountID} state={state} displayedInvoice={showInvoice&&invoicePaid?receiveInvoice.id:undefined}/>}
          {receiveRail !== "default" && !(receiveRail==="lightning"&&receiveInvoice) && <p>
            {receiveRail === "ark"
              ? "Share this code with someone sending from an Ark wallet. Both wallets must use the same network."
              : receiveRail === "bitcoin"
                ? "Incoming Bitcoin converts into Ark funds you can spend. Automatic conversion only accepts a zero fee. Keep this wallet open until the funds are available."
                : newLightning
                  ? "Share this code and the sender chooses the amount."
                  : "New Lightning invoices are unavailable with this wallet’s provider. Find past invoices in Activity."}
          </p>}
          {receiveRail === "default" && !invoicePaid && state.address && (pending.receive==="Preparing your QR code…" ? null : <DefaultReceiveCode ark={state.address} bitcoin={boardingAddress} lnurl={lnurl} receipt={receiveInvoice || undefined} amount={lightningAmount} onAmount={setLightningAmount} onInvoice={newLightning && !state.marketRecoveryRequired && !pending.receive ? createInvoice : undefined}/>)}
          {receiveRail === "ark" && state.address && (
            <ReceiveCode value={state.address} />
          )}
          {receiveRail === "bitcoin" && state.receiving?.address && (
            <>
              {state.conversion&&state.conversion.phase!=="completed"&&<div className="form-stack">
                <p role="status">{state.conversion.stage}</p>
                <Button variant="primary" onClick={()=>openConversion()}>{state.conversion.phase==="needs_review"||state.conversion.phase==="review"?"Review conversion":"View conversion details"}</Button>
              </div>}
              {state.conversion?.phase==="completed"&&!!state.conversion.pending?.length&&<Button onClick={()=>openSavedConversion(state.conversion!.pending![0].id)}>View saved conversions</Button>}
              <ReceiveCode value={`bitcoin:${state.receiving.address}`}
                variant={state.conversion && state.conversion.phase !== "completed" ? "secondary" : "primary"}/>
            </>
          )}
          {receiveRail==="lightning" && newLightning && !receiveInvoice && !lightningAmount && !state.marketRecoveryRequired && (lnurl
            ? <ReceiveCode value={lnurl} label="LNURL"/>
            : !pending.receive && !pending.lnurl && <Button onClick={()=>void run("lnurl","Getting your Lightning QR code…",()=>loadLnurl(receiveOpening.current))}>Get Lightning QR</Button>)}
          {receiveRail==="lightning" && !lnurl && !receiveInvoice && feedback("lnurl")}
          {showInvoice && (
            receiveInvoice ? <LightningReceiveDetails value={receiveInvoice} pending={!!pending.receive}
              onContinue={id=>void run("receive","Continuing your saved invoice…",()=>wallet.receiveLightning(undefined,id))}
              onRecovery={()=>{resetReceiveInvoice();setReceive(false);onSettings("recovery");}} onDone={invoicePaid?closeReceive:undefined}/>
            : newLightning && <details className="receive-amount" open={topUp?true:undefined}><summary>{lightningAmount ? "Invoice amount" : "Set an amount"}<ChevronDown aria-hidden="true"/></summary><form
              className="form-stack"
              onSubmit={event=>{
                event.preventDefault();
                createInvoice();
              }}
            >
              <Field label="Lightning amount in sats">
                <input value={lightningAmount} onChange={event=>setLightningAmount(event.target.value)}
                  required inputMode="numeric" pattern="[1-9][0-9]*"/>
              </Field>
              {state.marketRecoveryRequired ? accountRecovery() : <Button
                type="submit" variant="primary" disabled={!!pending.receive}>Create Lightning invoice</Button>}
            </form></details>
          )}
          {receiveRail === "bitcoin" && state.receiving && (
            <>
              <p role="status">{state.conversion?.phase==="completed"?state.conversion.stage:state.receiving.stage}</p>
              {state.receivingEnabled ? (
                <p className="caption">Automatic conversion is on. You can pause it in Settings.</p>
              ) : (
                <p>
                  Saved transfers are still checked.
                  <Button disabled={!!pending.receive} onClick={()=>void run("receive","Resuming automatic conversion…",()=>wallet.receiveBitcoin(true))}>Resume conversion</Button>
                </p>
              )}
              {state.receiving.stage !== "Bitcoin conversion completed" &&
                state.receiving.pendingSats !== "0" && (
                  <p>{sats(state.receiving.pendingSats)} sats incoming</p>
                )}
              {state.receiving.error && (
                <Notice tone="danger">{state.receiving.error}</Notice>
              )}
            </>
          )}
        </section>}
        {!conversionOpen && pending.receive!=="Preparing your QR code…" && <Disclosure title={<span className="receive-format-label"><strong>Choose another QR format</strong><span>{["Arkade", state.boardingEnabled && "Bitcoin", newLightning && "Lightning"].filter(Boolean).join(" · ")}</span></span>}><Tabs
          label="Receive method"
          value={receiveRail}
          items={rails}
          onChange={(rail) => {
            closeConversion();
            setReceiveRail(rail);

            if (rail === "bitcoin")
              void run("receive", "Opening Bitcoin receiving…", () =>
                wallet.receiveBitcoin(),
              );
          }}
        /></Disclosure>}
        {feedback("receive")}
      </Dialog>
      <Dialog
        open={send}
        onClose={() => setSend(false)}
        title="Send Bitcoin"
      >
        {state.marketRecoveryRequired&&accountRecovery()}
        <div ref={sendEntry} className="form-stack send-entry">
        {!reviewing&&!settlingTransfer&&(!state.payment||state.payment.id===previousPayment)&&(
          <div className="form-stack">
            {imported&&recipient===imported&&<p className="caption">Shared request. Check the recipient and amount before you continue.</p>}
            <RecipientField key={`${send}:${state.accountID}:${state.sessionActor}`} value={recipient} onChange={readDestination} newLightning={newLightning}
              onBlur={()=>{if(recipient&&parsedDestination?.raw===recipient&&!destinationChoices.length&&!savedLightningReceipt)setDestinationError(parsedDestination.error??"Check the recipient.");}}
              readOnly={review||!!pending.send||state.withdrawal?.phase==="running"||sendRail==="lightning"&&!!state.lightningSend?.funding&&!["paid","refunded"].includes(state.lightningSend.phase)}/>
            {destinations.length>1&&<div className="payment-options" role="group" aria-label="Payment options">
              {destinations.map(choice=><Button key={choice.rail} aria-pressed={selectedRail===choice.rail}
                disabled={review||!!pending.send} onClick={()=>{setSendRail(choice.rail);setDestinationError("");if(choice.amount)setAmount(choice.amount);}}>
                {selectedRail===choice.rail&&<Check size={16} aria-hidden="true"/>}
                {choice.rail==="ark"?"Instant Ark":choice.rail==="bitcoin"?"Bitcoin on-chain":"Lightning"}
              </Button>)}
            </div>}
            {choiceRequired&&<p className="caption">Choose one payment method. Your approval applies only to that choice.</p>}
            {recipient&&!destinationCurrent&&<p className="caption" role="status">Checking payment destination…</p>}
            {destinationError&&<p className="caption" role="alert">{destinationError}</p>}
          </div>
        )}
        <div
          hidden={sendRail !== "ark"}
          data-payment-panel="ark"
          role="region"
          aria-label="Ark payment"
        >
          {state.payment && !state.payment.observed && state.payment.id!==previousPayment ? (
            <div className="form-stack">
              <h3>Waiting for payment confirmation</h3>
              <strong className="amount-medium">
                {sats(state.payment.amount)}
                <small> sats</small>
              </strong>
              <code>{state.payment.address}</code>
              <p>
                Check whether this payment completed. This checks the saved payment without sending another.
              </p>
              <Button
                variant="primary"
                disabled={!!pending.send}
                onClick={() =>
                  void run("send", "Checking the saved payment…", () =>
                    wallet.resumePayment(state.payment!.id),
                  )
                }
              >
                Check payment
              </Button>
            </div>
          ) : state.payment?.observed &&
            state.payment.id !== previousPayment ? (
            <div className="receipt" role="status">
              <Check aria-hidden="true" />
              <h3>Bitcoin sent</h3>
              <strong>{sats(state.payment.amount)} sats</strong>
              <code>{state.payment.address}</code>
              {state.payment.backupPending && (
                <p>
                  Your payment is complete. Its backup is still being saved.
                </p>
              )}
            </div>
          ) : (
            <form
              className="form-stack payment-entry"
              onSubmit={(event) => {
                event.preventDefault();
                try {chosenDestination();paymentAmount(amount);}catch(error){
                  setDestinationError(error instanceof Error?error.message:"Check the payment destination.");
                  return;
                }
                setDestinationError("");
                if (!reviewing) {
                  setReview(true);
                  return;
                }
                if(!canSend)return;
                void run(
                  "send",
                  "Sending your payment…",
                  async () => {
                    await wallet.send(chosenDestination().address, amount);
                    setReview(false);
                    // Keep the approved destination in the saved receipt.
                    setAmount("");
                  },
                );
              }}
            >
              {reviewing&&<h3>Confirm your payment</h3>}
              {reviewing ? (
                <>
                  <strong className="amount-medium">{sats(amount)}<small> sats to recipient</small></strong>
                  <dl className="value-list payment-review">
                    <div><dt>Recipient</dt><dd><code>{destination.address}</code></dd></div>
                    <div><dt>Fee</dt><dd>0 sats</dd></div>
                    <div><dt>Total cost</dt><dd>{sats(amount)} sats</dd></div>
                  </dl>
                  <p className="caption">Instant Ark payment.</p>
                  {!pending.send&&<PaymentFunds state={state} amount={amount}/>}
                </>
              ) : destination?.rail==="ark"&&!choiceRequired ? (
                <>
                  <Field label="Amount in sats">
                    <input value={amount} onChange={event=>setAmount(event.target.value)}
                      aria-invalid={!!amountIssue} aria-describedby={amountIssue?"ark-payment-amount-error":undefined}
                      readOnly={!!destinations.find(choice=>choice.rail===sendRail)?.amount}
                      required inputMode="numeric" pattern="[1-9][0-9]*"/>
                  </Field>
                  <PaymentFunds state={state} amount={amountIssue ? undefined : amount}/>
                  {amountIssue
                    ? <p className="payment-hint" id="ark-payment-amount-error" role="alert">{amountIssue}</p>
                    : <p className="payment-hint">Instant Ark payment · at least 330 sats · fee 0 sats.</p>}
                </>
              ) : null}
              <Button
                type="submit"
                variant="primary"
                disabled={!!pending.send || !state.connected || reviewing&&!canSend || !destinationCurrent || !!amountIssue || !amount || choiceRequired || !destinations.some(choice=>choice.rail===sendRail)}
              >
                {reviewing ? `Send ${amount} sats` : "Review payment"}
              </Button>
              <Button
                variant="quiet"
                disabled={!!pending.send}
                onClick={() => (reviewing ? setReview(false) : setSend(false))}
              >
                {reviewing ? "Edit payment" : "Cancel"}
              </Button>
            </form>
          )}
        </div>
        <div
          hidden={sendRail !== "lightning"}
          data-payment-panel="lightning"
          role="region"
          aria-label="Lightning payment"
        >
          {!newLightning&&!savedLightningReceipt&&<Notice tone="caution">New Lightning payments are unavailable with this wallet’s provider. Ask for an Ark or Bitcoin address.</Notice>}
          {newLightning&&destination?.lnurl&&(!selectedLightningReceipt||selectedLightningReceipt.phase==="paused"&&!selectedLightningReceipt.id)&&send&&<LnurlPayment key={JSON.stringify([destination.address,state.accountID,state.sessionActor])} state={state} target={destination.address} disabled={!!pending.send||!destinationCurrent||!!state.marketRecoveryRequired} onInvoice={invoice=>void run("send","Checking Lightning invoice and fee…",()=>wallet.quoteLightning(invoice,destination.address))}/>}
          {newLightning&&!destination?.lnurl&&!selectedLightningReceipt && (
            <form
              className="form-stack"
              onSubmit={(event) => {
                event.preventDefault();
                void run("send", "Checking Lightning invoice and fee…", () =>
                  wallet.quoteLightning(chosenDestination().address),
                );
              }}
            >
              {destination?.rail==="lightning"&&<>
                <Field label="Amount in sats"><input value={destination.amount??""} readOnly inputMode="numeric"/></Field>
                <PaymentFunds state={state} amount={destination.amount} fee={pending.send ? "checking" : "unquoted"}/>
              </>}
              <Button
                type="submit"
                variant="primary"
                disabled={
                  !!pending.send ||
                  !canSend || !destinationCurrent || !newLightning ||
                  state.lightningSend?.phase === "quoting" || choiceRequired || !destinations.some(choice=>choice.rail==="lightning")
                }
              >
                Review Lightning payment
              </Button>
            </form>
          )}
          {(newLightning||savedLightningReceipt)&&selectedLightningReceipt&&<LightningSendDetails state={state} value={selectedLightningReceipt} pending={!!pending.send}
            canPay={!!canSend&&destinationCurrent&&destinations.find(choice=>choice.rail==="lightning")?.address===(destination?.lnurl?selectedLightningReceipt.target:selectedLightningReceipt.invoice)}
            onSubmit={id=>void run("send","Continuing your saved Lightning payment…",()=>wallet.payLightning(id))}
            onRecovery={()=>{setSend(false);onSettings("recovery");}} onDone={()=>setSend(false)}/>}
          {newLightning&&!destination?.lnurl&&selectedLightningReceipt?.phase==="paused"&&!selectedLightningReceipt.id&&!selectedLightningReceipt.funding&&!selectedLightningReceipt.attemptStatus&&<div className="action-row">
            <Button disabled={!!pending.send||!canSend||!destinationCurrent||!destinations.some(choice=>choice.rail==="lightning")} onClick={()=>void run("send","Checking Lightning invoice and fee…",()=>wallet.quoteLightning(selectedLightningReceipt.invoice!,selectedLightningReceipt.target))}>Try again</Button>
            <Button variant="quiet" disabled={!!pending.send} onClick={()=>sendEntry.current?.querySelector<HTMLInputElement>("input")?.focus()}>Edit payment</Button>
          </div>}
        </div>
        <div hidden={sendRail !== "bitcoin"}>
          <BitcoinWithdrawal
            state={state}
            editing={sendRail === "bitcoin"}
            canSend={!!canSend&&destinationCurrent}
            destination={destinations.find(choice=>choice.rail==="bitcoin")}
          />
        </div>
        {feedback("send")}
        </div>
      </Dialog>
      <Dialog
        open={reveal || !!revealed}
        onClose={closePhrase}
        title="Recovery phrase"
        description="Keep these words private. Anyone with them may control your wallet."
      >
        {revealed ? (
          <div
            className="form-stack"
            role="region"
            aria-label="View recovery phrase"
          >
            <p>Write these words down and keep them offline.</p>
            <div className="phrase-actions">
              <Button variant="quiet" aria-controls="saved-phrase" aria-pressed={visible} onClick={() => setVisible(!visible)}>
                {visible ? (
                  <EyeOff aria-hidden="true" />
                ) : (
                  <Eye aria-hidden="true" />
                )}
                {visible ? "Hide phrase" : "Show phrase"}
              </Button>
              <Button variant="quiet" aria-label="Copy recovery phrase" onClick={() => void copyPhrase(revealed)}>
                {phraseCopied ? (
                  <Check aria-hidden="true" />
                ) : (
                  <Copy aria-hidden="true" />
                )}
                {phraseCopied ? "Copied" : "Copy phrase"}
              </Button>
            </div>
            <PhraseGrid phrase={revealed} revealed={visible} autoFocus id="saved-phrase" />
            <Button variant="primary" onClick={closePhrase}>
              Done
            </Button>
            <Button variant="quiet" onClick={() => wallet.lock()}>
              Lock wallet
            </Button>
          </div>
        ) : (
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void run(
                "phrase",
                "Unlocking your recovery phrase…",
                async () => {
                  const request = Symbol();
                  revealRequest.current = request;
                  const reply = await wallet.reveal(password);
                  if (revealRequest.current !== request || current.current.sessionActor !== state.sessionActor)
                    return;
                  setPassword("");
                  setRevealed(reply.phrase!);
                  setReveal(false);
                },
              );
            }}
          >
            <Field label="Wallet password">
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                autoComplete="current-password"
              />
            </Field>
            <Button type="submit" variant="primary" disabled={!!pending.phrase}>
              Reveal recovery phrase
            </Button>
            <Button onClick={closePhrase}>Cancel</Button>
          </form>
        )}
        {feedback("phrase")}
      </Dialog>
    </>
  );
}

function PaymentSummary({
  title,
  status,
  action,
  onOpen,
  children,
}: {
  title: string;
  status: ReactNode;
  action: string;
  onOpen: () => void;
  children?:ReactNode;
}) {
  return (
    <div className="recent-payment">
      <ArrowUpRight aria-hidden="true" />
      <div>
        <strong>{title}</strong>
        <p>{status}</p>
        {children}
      </div>
      <Button variant="quiet" onClick={onOpen}>
        {action}
      </Button>
    </div>
  );
}
