import {useDeviceAccess,useWalletActions,usePrivatePhrase} from "./wallet-actions";
import {receiveProgress,type FundingRequest} from "../trade/funding-request";
import {CopyOutpoint} from "../ui/CopyOutpoint";
import {WalletSigningReview} from "./WalletSigningReview";
import {PaymentMark} from "../ui/SuccessSplash";
import {ConnectionSettings} from "../ConnectionChoice";
import {HelpMenu} from "../help/HelpMenu";
import {InstalledSettings} from "../ui/InstalledSettings";
import {forgetPush} from "../trade/browser-notifications";
import {WebInstall} from "../ui/WebInstall";
import {installed,mobileShell} from "../installed";
import {BackupDetails} from "./BackupStatus";
import {executorMaxFeeSats,recoveryMessage,RecoveryFailure,FinancialPending,type WalletState} from "./types";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Bell,
  ChevronDown,
  ChevronRight,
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
import { wallet } from "./client";
import {formatLockMinutes,lockOptions,readLockMinutes,type LockMinutes} from "./reload-session";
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
import {LnurlPayment,type DirectPayment} from "./LnurlPayment";
import {RecipientField} from "./RecipientField";
import {PaymentFunds} from "./PaymentFunds";
import {usePaymentInput} from "./usePaymentInput";
import { PhraseGrid } from "../ui/PhraseGrid";
import { HomeBalance, HomeMarket } from "./Home";
type Rail = "ark" | "bitcoin" | "lightning";
const exitOutputCount = (count: number) => `${count} ${count === 1 ? "output" : "outputs"}`;
const enablingService = "Enabling service…";
const pausingService = "Pausing service…";
const settingsLabels = {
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
  wallet: "Sell offers and wallet maintenance",
  telegram: "Trade notifications on Telegram",
  connection: "Direct or Tor",
  advanced: "Payment recovery, unilateral exit and diagnostics",
};

const BitcoinRecovery = lazy(() => import("./BitcoinRecovery").then(module => ({default: module.BitcoinRecovery})));
const TelegramSettings = lazy(() => import("./TelegramSettings"));

export function WalletPanel({
  state: snapshot,
  online = true,
  hideAmounts,
  onToggleAmounts,
  view,
  onWallet,
  onSettings,
  settingsSection: settingsTab = "menu",
  onMarket, onBrowse,
  onCreateOffer,
  draftPending,
  topUp, onTopUp,
  liveTrades = [],
  priorities,
  publicOffers = [],
  actorFor,
  pendingTrade,
  pendingOffer,
  onOpenTrade,
  onAllTrades,
  dismissRestore,
}: {
  state: WalletState;
  online?: boolean;
  hideAmounts: boolean;
  onToggleAmounts: () => void;
  view: "wallet" | "settings" | undefined;
  onWallet?:()=>void;
  onSettings: (section?:SettingsSection) => void;
  settingsSection?: SettingsSection;
  onBrowse?: () => void;
  onMarket: (direction: "buy" | "sell") => void;
  onCreateOffer?: () => void;
  draftPending?: boolean;
  topUp?: FundingRequest;
  onTopUp?: (value?:FundingRequest)=>void;
  liveTrades?: Trade[];
  priorities?: ReadonlyMap<string,import("../trade/attention").Attention>;
  publicOffers?: Trade[];
  actorFor?: (trade: Trade) => string | undefined;
  pendingTrade?: Trade;
  pendingOffer?: ReactNode;
  onOpenTrade?: (trade: Trade) => void;
  onAllTrades?: () => void;
  dismissRestore?: () => void;
}) {
  // The browser can go offline before the worker's next balance read.
  // Keep the snapshot visible and treat it as stale in every payment panel.
  const state = !online && snapshot.connected ? {...snapshot, connected: false} : snapshot;
  const {current,run,feedback,pending,errors,setErrors}=useWalletActions(state);
  const [deviceAccess,setDeviceAccess]=useDeviceAccess(state,mobileShell&&view==="settings"&&settingsTab==="lock");
  const [password,setPassword]=useState(""), [revealed,setRevealed]=useState("");
  const [reveal,setReveal]=useState(false);
  const {visible,setVisible,phraseCopied,copyPhrase}=usePrivatePhrase(reveal||!!revealed);
  const [enableFromSettings,setEnableFromSettings]=useState(false);
  useEffect(()=>{
    if(!installed)return;
    const clear=()=>{
      revealRequest.current=undefined;
      setPassword("");setEnableFromSettings(false);
      setVisible(false);setRevealed("");setReveal(false);
    };
    window.addEventListener("arket-lock",clear);
    return ()=>window.removeEventListener("arket-lock",clear);
  },[]);
  const [receive, setReceive] = useState(false),
    [receiveRail, setReceiveRail] = useState<Rail | "default">("default"),
    [enteredReceiveAmount, setLightningAmount] = useState<string>(),
    [receiveInvoiceID, setReceiveInvoiceID] = useState<string>();
  useEffect(()=>{
    if(!receive||!state.connected||!state.boardingEnabled)return;
    wallet.receiveView(true);
    return ()=>wallet.receiveView(false);
  },[receive,state.connected,state.boardingEnabled,state.sessionActor]);
  const [conversionOpen,setConversionOpen]=useState(false);
  const progress=topUp&&receiveProgress(topUp,{
    availableSats:state.availableSats,connected:state.connected,preparing:!!pending.receive,
    conversionPending:conversionOpen&&state.conversion?.phase!=="completed",
  });
  const remaining=progress?.remaining??0n;
  const lightningAmount=enteredReceiveAmount??progress?.suggested??"";
  const [receiver,setReceiver]=useState<{account?:string; actor?:string; ark?:string; bitcoin?:string; url:string}>();
  const receiveOpening = useRef(0);
  function resetReceiveInvoice() {
    receiveOpening.current++;
    setReceiveInvoiceID(undefined);
    setLightningAmount(undefined);
  }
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
  // Keep the code stable while open. The worker owns registration freshness
  // across openings and verifies the binding again after an unlock.
  const canRegister=newLightning && !state.marketRecoveryRequired;
  const lnurl=canRegister && receiver && receiver.account===state.accountID && receiver.actor===state.sessionActor &&
    receiver.ark===state.address && receiver.bitcoin===state.receiving?.address ? receiver.url : undefined;
  const needsLnurl=receive && (receiveRail==="default" || receiveRail==="lightning") &&
    state.connected && canRegister && !!state.address && !lnurl && !lightningAmount && !receiveInvoice;
  const register=needsLnurl && !pending.receive && !pending.lnurl && !errors.lnurl;
  useEffect(()=>{
    if(register)loadLnurl();
  },[register]);
  // Only this opening's invoice can replace a QR. Other credits belong to
  // the wallet and leave the active request and any amount draft intact.
  const invoicePaid=receiveInvoice?.phase==="claiming"||receiveInvoice?.phase==="ready";
  const showInvoice=receiveRail==="lightning"||receiveRail==="default"&&invoicePaid;
  const destinationChoices=destinationMatchesDraft?parsedDestination.choices:[];
  // A saved outcome remains readable after invoice expiry or an address refresh.
  // This comparison grants no approval; canPay still requires fresh validation.
  const invoiceDraft=recipient.trim().replace(/^lightning:/i,"");
  const receiptOptions=state.lightningSend?.invoice&&/^bitcoin:/i.test(invoiceDraft)&&invoiceDraft.length<=12000
    ? new URLSearchParams(invoiceDraft.split("?",2)[1]).getAll("lightning") : [];
  // A unified request contains the LNURL. Its quote has a different, newly
  // issued invoice, so match the selected destination against the saved target.
  const lightningAddress=destinationChoices.find(choice=>choice.rail==="lightning")?.address??
    (receiptOptions.length===1?receiptOptions[0]:invoiceDraft);
  const selectedLightningReceipt=(state.lightningSend?.target===lightningAddress||
    state.lightningSend?.invoice?.toLowerCase()===lightningAddress.toLowerCase())?state.lightningSend:undefined;
  const savedLightningReceipt=!!selectedLightningReceipt?.id;
  // Keep saved approvals and the unsupported-invoice explanation reachable,
  // but don't offer a new Lightning route in a mixed payment request.
  const destinations=newLightning||savedLightningReceipt?destinationChoices:destinationChoices.filter(choice=>choice.rail!=="lightning");
  const unavailableInvoice=!newLightning&&!savedLightningReceipt&&destinations.length===0&&destinationChoices.some(choice=>choice.rail==="lightning");
  const selected=selectedLightningReceipt?.funding||(!newLightning&&savedLightningReceipt)||unavailableInvoice?"lightning":destinations.length===1?destinations[0].rail:selectedRail??"ark";
  const target=destinations.find(choice=>choice.rail===selected);
  // Only a standalone address can offer another rail. A Lightning choice
  // inside a unified request must stay bound to that choice.
  const [direct,setDirect]=useState<DirectPayment>();
  const [previousPayment,setPreviousPayment]=useState<string>();
  const destination:PaymentDestination|undefined=direct??target;
  // Sending can rotate our HD address and clear the draft. Keep the new
  // Ark receipt visible even when the original recipient was a Lightning address.
  const transfer=state.payment?.id!==previousPayment?state.payment:undefined;
  const sendRail=direct||transfer?"ark":selected;
  const choiceRequired=destinations.length>1&&!selectedRail;
  const amount=destination?.amount??enteredAmount;
  let amountIssue="";
  if(amount){try{paymentAmount(amount);}catch(error){amountIssue=(error as Error).message;}}
  const [destinationError,setDestinationError]=useState("");
  const [imported,setImported]=useState("");
  const [review,setReview]=useState(false);
  const reviewing=review&&!!destination;
  useLayoutEffect(()=>{
    // A review grants no consent across wallet/session or HD-address changes.
    // Keep the draft; parsing will enable a fresh review in this session.
    setReview(false);
    setDirect(undefined);
    setDestinationError("");
  },[state.accountID,state.sessionActor,state.address]);
  const [relayAddresses,setRelayAddresses]=useState(state.relays??["",""]);
  const [showBitcoinRecovery, setShowBitcoinRecovery] = useState(false);
  const selectedRelays=relayAddresses.map(url=>url.trim()).filter(Boolean);
  const revealRequest = useRef<symbol | undefined>(undefined);
  useLayoutEffect(()=>()=>{revealRequest.current=undefined;},[]);
  const uiMarks = useRef(new Set<string>());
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
  const tradePending=!!state.financialRecovery?.unresolved;
  const takeUpdates=Object.values(state.tradeFeedback??{}).filter(row=>
    row.takeRecovery&&(row.pending||row.id===state.tradeProgress?.id&&row.takeRecovery==="returned"));
  const settlingTransfer = !!state.withdrawal?.id&&["running","paused"].includes(state.withdrawal.phase)||
    !!state.lightningSend?.funding&&!["paid","refunded"].includes(state.lightningSend.phase);
  const conversionActive=!!state.conversion&&(state.conversion.phase!=="completed"||!!state.conversion.pending?.length);
  const recoveryNeedsRecords=state.marketRecoveryRequired&&["incomplete","invalid","unresolved"].includes(state.preparation?.issue?.kind??"");
  const hasFunds = !state.ordinaryCheckNeeded && !state.marketRecoveryRequired && BigInt(state.availableSats ?? "0") > 0n;
  const canSend =
    state.connected && hasFunds && state.renewal?.phase !== "running" && state.withdrawal?.phase !== "running";
  const walletTotal=state.totalSats??state.availableSats;
  const canPreviewLightning=newLightning&&state.connected&&walletTotal==="0"&&!state.ordinaryCheckNeeded&&!state.marketRecoveryRequired;
  const canOpenSend=canSend||canPreviewLightning||state.connected&&state.marketRecoveryRequired&&BigInt(walletTotal??"0")>0n;
  const openingPaused=state.preparation?.phase==="paused"&&(online||state.discoveryRequired);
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
  function readDestination(raw:string) {
    setImported("");
    setRecipient(raw);
    setDirect(undefined);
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
    setDirect(undefined);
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
    setReceiver(undefined);
    setErrors(old=>({...old,receive:undefined,lnurl:undefined}));
    setReceiveRail("default");
    setConversionOpen(false);
    setReceive(true);
    if (!online && state.address) return;
    const needsAddress=(view?:WalletState)=>view?.boardingEnabled && view.receivingEnabled !== false && !view.receiving?.address;
    if(state.connected&&!needsAddress(state))return;
    const opening=receiveOpening.current;
    void run("receive", "Preparing your QR code…", async () => {
      const connected = state.connected ? state : (await wallet.connect()).state;
      if(opening!==receiveOpening.current)return;
      if(needsAddress(connected))await wallet.receiveBitcoin();
    });
  }
  useLayoutEffect(()=>{
    if(!topUp)return;
    openReceive();
    return ()=>{resetReceiveInvoice();setConversionOpen(false);setReceive(false);};
  },[topUp]);
  useEffect(()=>{
    if(topUp&&progress?.funded)onTopUp?.({...topUp,phase:"funded"});
  },[topUp,progress?.funded,onTopUp]);
  function closeReceive(){
    closeConversion();
    resetReceiveInvoice();
    setReceive(false);
    if(topUp)onTopUp?.();
  }
  usePaymentInput(state.sessionActor,!!state.address&&state.connected&&
    !state.ordinaryCheckNeeded&&!state.ordinaryOutcomeUnknown&&!pending.send&&!pending.receive&&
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
  function loadLnurl(){
    void run("lnurl","Getting your Lightning QR code…",async()=>{
      const {receiverLnurl:url}=await wallet.receiveLightning(undefined,undefined,true);
      if(!url)throw new Error("Could not get your Lightning QR code. Try again.");
      if(current.current.sessionActor===state.sessionActor && current.current.accountID===state.accountID)
        setReceiver({account:state.accountID,actor:state.sessionActor,ark:state.address,bitcoin:state.receiving?.address,url});
    });
  }
  useEffect(()=>{
    if(import.meta.env.MODE==="native" || !navigator.storage?.persist)return;
    void (async()=>{
      try{
        const key="arket.storage-persistence-requested";
        if(localStorage.getItem(key))return;
        localStorage.setItem(key,"1");
        if(!await navigator.storage.persisted())await navigator.storage.persist();
      }catch{ /* Browser storage permission is optional. */ }
    })();
  },[]);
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
  return (
    <>
      <div hidden={view !== "wallet"} className="wallet-overview">
        <div className="home-wallet">
        <HomeBalance state={state} online={online} hideAmounts={hideAmounts} onToggle={onToggleAmounts} onRetry={()=>void wallet.prepare(true)}
          tradePending={tradePending}>
          <div className="action-row">
            <Button
              variant={hasFunds ? "primary" : "secondary"}
              disabled={!canOpenSend || !!pending.send}
              onClick={() => openSend()}
            >
              <ArrowUpRight aria-hidden="true" />
              Send
            </Button>
            <Button
              variant={hasFunds ? "secondary" : "primary"}
              disabled={!!pending.receive}
              onClick={()=>openReceive()}
            >
              <ArrowDownLeft aria-hidden="true" />
              Receive
            </Button>
          </div>
        </HomeBalance>
        {dismissRestore && state.connected &&
          state.preparation?.phase==="ready" && !state.discoveryRequired && !state.marketRecoveryRequired &&
          <div className="wallet-security-line restore-arrival">
            <span role="status">Wallet restored</span>
            <Button variant="quiet" onClick={dismissRestore}>Dismiss</Button>
          </div>}
        {state.marketRecoveryRequired && <section className="home-recovery" aria-label="Trade recovery">
          <h2>{state.preparation?.phase === "paused" ? "Account recovery needs attention" : "Checking trade records"}</h2>
          <p>{state.preparation?.phase === "paused" ? state.preparation.message : "You can browse while Arket checks saved trades, payments and reservations. Keep your old device until you’ve checked them."}</p>
          <Button variant="quiet" onClick={() => onSettings("recovery")}>View recovery details <ChevronRight aria-hidden="true" /></Button>
        </section>}
        {!(state.ordinaryCheckNeeded&&errors.wallet instanceof FinancialPending)&&feedback("wallet")}
        {!send&&!(state.ordinaryCheckNeeded&&errors.send instanceof FinancialPending)&&feedback("send")}
        {!state.marketRecoveryRequired&&(openingPaused||conversionActive||!tradePending&&(state.renewal?.phase==="running"||state.renewal?.phase==="paused"))&&<div className="wallet-security-line" role="status">
          <div>
          {openingPaused ? state.preparation?.message : state.conversion&&state.conversion.phase!=="completed"?"Bitcoin conversion · "+(state.conversion.phase==="needs_review"||state.conversion.phase==="review"?"Your fee approval is needed":state.conversion.phase==="running"?"In progress":"Paused"):state.renewal?.stage}
          {state.preparation?.issue?.service&&<Disclosure title="Service details"><p>Service: {state.preparation.issue.service}</p></Disclosure>}
          </div>
          {openingPaused&&<Button variant="quiet" onClick={()=>void wallet.prepare(true)}>
            {state.discoveryRequired?"Retry discovery":"Retry connection"}
          </Button>}
          {!openingPaused&&conversionActive&&<Button variant="quiet" onClick={()=>state.conversion!.phase==="completed"?openSavedConversion(state.conversion!.pending![0].id):openConversion()}>
            {state.conversion!.phase==="completed"?"View saved conversions":state.conversion!.phase==="needs_review"||state.conversion!.phase==="review"?"Review conversion":"View conversion details"}
          </Button>}
          {!openingPaused&&!conversionActive&&state.renewal?.phase==="paused"&&!tradePending&&
            (state.renewal.reason==="outcome"?<Button variant="quiet" onClick={()=>onSettings("advanced")}>View details</Button>:
              <Button variant="quiet" disabled={!!pending.wallet} onClick={()=>void run("wallet","Checking renewal…",()=>wallet.renew())}>Retry renewal</Button>)}
        </div>}
        {state.ordinaryCheckNeeded&&<Notice tone="caution" title={state.ordinaryOutcomeUnknown?"Waiting for payment confirmation":"Payment needs checking"}>
          <p>{state.ordinaryOutcomeUnknown?"The wallet cannot identify which funds the earlier payment used. Spending is paused until the provider confirms its outcome.":"Check whether the previous payment completed before sending a replacement."}</p>
          {state.ordinaryOutcomeUnknown?<Button onClick={()=>onSettings("advanced")}>View details</Button>:
            <Button disabled={!!pending.wallet} onClick={()=>void run("wallet","Checking pending wallet payments…",()=>wallet.recoverOrdinary())}>Check pending payments</Button>}
        </Notice>}
        {state.payment && (
          <PaymentSummary
            title={state.payment.observed ? "Bitcoin sent" : "Payment saved"}
            status={
              <>
                {hideAmounts ? "•••••" : sats(state.payment.amount)} sats ·{" "}
                {state.payment.observed
                  ? "Payment complete in Ark"
                  : "Waiting for confirmation"}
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
        {view === "wallet" && pendingOffer}
        {view === "wallet" && takeUpdates.map(row => (
          <div key={row.id} className="wallet-security-line" role="status">{row.stage}</div>
        ))}
        </div>
        {view === "wallet" && (
          <HomeMarket onBrowse={onBrowse} onMarket={onMarket} onCreateOffer={onCreateOffer} draftPending={draftPending} onOpenTrade={onOpenTrade} onAllTrades={onAllTrades}
            liveTrades={liveTrades} publicOffers={publicOffers} actorFor={actorFor} priorities={priorities} hideAmounts={hideAmounts}
            showGuide={walletTotal === "0" && state.connected && !state.marketRecoveryRequired && !state.discoveryRequired &&
              !tradePending && !conversionActive && !BigInt(state.receiving?.pendingSats ?? "0")} />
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
        {import.meta.env.MODE==="native"&&installed&&<InstalledSettings/>}
        {import.meta.env.MODE!=="native"&&<WebInstall/>}
        <Section title="Chat privacy" help="Share which messages you’ve viewed on this device. Turn this off to stop sharing and seeing read receipts.">
          <label className="checkbox-field">
            <input type="checkbox" checked={state.readReceipts!==false} disabled={!!pending.readReceipts}
              onChange={event=>{const enabled=event.target.checked;void run("readReceipts","Saving…",()=>wallet.readReceipts(enabled));}}/>
            Read receipts
          </label>
          {feedback("readReceipts")}
        </Section>
        <Section title="Wallet maintenance"
          help="The Ark operator can sign offline renewals without you. You trust it to return the funds to your wallet and respect the fee limit. Trade escrow is separate. Turning this off stops new registrations. Existing addresses keep their terms.">
          <label className="checkbox-field">
            <input type="checkbox" checked={pending.delegation===enablingService||pending.delegation!==pausingService&&state.delegationEnabled!==false} disabled={!!pending.delegation}
              aria-describedby="maintenance-fee" onChange={event=>{const enabled=event.target.checked;void run("delegation",enabled?enablingService:pausingService,()=>wallet.delegation(enabled));}}/>
            Allow Arkade to renew funds
          </label>
          <p id="maintenance-fee" className="caption">Up to {sats(String(executorMaxFeeSats))} sats per renewal.</p>
          {feedback("delegation")}
          {state.delegationEnabled&&state.executorURL&&<Button disabled={!!pending.delegation} onClick={()=>void run("delegation","Registering address…",()=>wallet.retryDelegation())}>Retry registration</Button>}
          {state.executorURL&&<Disclosure title="Service address"><p className="caption">{state.executorURL}</p></Disclosure>}
        </Section>
        {state.boardingEnabled&&<Section title="Bitcoin receiving" description="Convert deposits while Arket is open. Existing offline addresses keep their terms.">
          <Button disabled={!!pending.receive} onClick={()=>void run("receive",state.receivingEnabled?"Pausing conversion…":"Resuming conversion…",()=>wallet.receiveBitcoin(!state.receivingEnabled))}>
            {state.receivingEnabled?"Pause automatic conversion":"Resume automatic conversion"}
          </Button>{feedback("receive")}
        </Section>}
        {view==="settings"&&state.standing&&<Disclosure title="Reputation">
          <p>{state.standing.tier} · {state.standing.count} {state.standing.count===1?"point":"points"}</p>
          <p className="caption">This score is experimental. Arket doesn’t currently use it for trading.</p>
        </Disclosure>}
        </>}
        {settingsTab==="advanced"&&<>
        <Section
          title="Payment recovery"
          description="Check unfinished payments before sending a replacement."
        >
          <Button disabled={!!pending.wallet} onClick={()=>void run("wallet","Checking wallet connection…",()=>wallet.connect())}>Reconnect wallet</Button>
          {feedback("wallet")}
          {tradePending&&<div className="wallet-security-line" role="status">
            <span>A saved trade still has reserved funds.</span>
            {pendingTrade&&onOpenTrade?<Button variant="quiet" onClick={()=>onOpenTrade(pendingTrade)}>Open trade</Button>:onAllTrades&&<Button variant="quiet" onClick={onAllTrades}>View trades</Button>}
          </div>}
          {state.ordinaryOutcomeUnknown&&<Notice tone="caution" title="Provider confirmation needed">
            <p>Keep this browser’s wallet records while you wait for payment confirmation. You can still receive Bitcoin.</p>
          </Notice>}
          {!tradePending && state.renewal?.phase==="paused"&&!conversionActive&&<Notice tone="caution">{state.renewal.stage}</Notice>}
          {state.conversion&&state.conversion.phase!=="completed"&&<div className="form-stack"><p>{state.conversion.stage}</p><Button onClick={()=>openConversion()}>View Bitcoin conversion</Button></div>}
          <Disclosure title="Payment recovery details">
            {state.financialRecovery?.pending&&<p className="caption">Saved operation {state.financialRecovery.pending.id.slice(0,12)}</p>}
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
          {!tradePending && state.renewal && state.renewal.phase!=="paused" && (
            <p role="status">
              {state.renewal.stage}
              {state.renewal.error ? `: ${state.renewal.error}` : ""}
            </p>
          )}
          <div className="action-row">
            <div className="help-label"><Button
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
            </Button><HelpTip label="expiring Ark funds">Your open wallet can renew eligible funds for free. Funds reserved for payments or trades are excluded.</HelpTip></div>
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
          title="Device access for unilateral exits"
          help="Choose which device can continue an exit. Your ordinary wallet payments and trades work independently."
        >
          <p role="status">
            {captureClaim ? "This device can continue unilateral exits."
              : otherDeviceActive ? "Another device has exit access."
              : state.writer?.owned ? "Exit access expired. Enable it again to continue."
              : "You can enable exit access on this device."}
          </p>
          <div className="action-row">
            {captureClaim?<Button disabled={!!pending.device} onClick={()=>void run("device","Disabling exit access…",()=>wallet.writer("release"))}>Disable exit access</Button>:
              <Button disabled={!!pending.device||!state.recoveryVerified} onClick={()=>void run("device",otherDeviceActive?"Checking exit access…":"Enabling this device…",()=>wallet.writer(otherDeviceActive?"status":"claim"))}>
                {otherDeviceActive?"Check again":"Enable exit access"}
              </Button>}
          </div>
          <Disclosure title="Exit access details">
            <p className="caption">Wallet {state.accountID?.slice(0,12)} · Platform {globalThis.location.origin}</p>
            <Button disabled={!!pending.device} onClick={()=>void run("device","Checking device status…",()=>wallet.writer("status"))}>Check device status</Button>
            <p className="caption">Exit access expires after two idle minutes. Set the wallet lock timer in Preferences.</p>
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
          <p className="caption" data-backup-audit={state.recoveryVerified?"complete":"unchecked"}>{state.recoveryVerified?"Backup archive check complete. Account admission is checked separately.":recoveryIssue?"The last backup archive check did not finish.":"Backup archive not checked in this session."}</p>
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
          {!state.relays?.length&&<p className="caption" role="status">
            No backup addresses are available yet. The trading relay alone cannot provide two independent backups.
            To restore a wallet, enter the original backup addresses you saved with your recovery phrase.
          </p>}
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
              Keep your saved addresses with your recovery phrase. To replace a service, keep at least one original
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
          {import.meta.env.MODE==="native"&&mobileShell&&<ConnectionSettings/>}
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
      <Dialog open={enableFromSettings} onClose={()=>{setEnableFromSettings(false);setPassword("");}} title="Enable biometric unlock">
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
      <Dialog open={logoutOpen&&view==="settings"} onClose={closeLogout} title="Remove saved sign-in"
        description="Make sure you have a private copy of your recovery phrase."
        footer={<div className="action-row">
          <Button onClick={closeLogout}>Cancel</Button>
          <Button variant="primary" disabled={!logoutBackedUp} onClick={()=>{void wallet.logout(installed?undefined:forgetPush).catch(()=>{});}}>Remove saved sign-in</Button>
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
          {receiveRail !== "default" && receiveRail !== "bitcoin" && !(receiveRail==="lightning"&&receiveInvoice) && <p>
            {receiveRail === "ark"
              ? "Share this code with someone sending from an Ark wallet. Both wallets must use the same network."
              : newLightning
                  ? lightningAmount ? "Create an invoice to check the receiving fee." : "The sender chooses the amount. Set an amount to check the receiving fee."
                  : "New Lightning invoices are unavailable with this wallet’s provider. Find past invoices in Activity."}
          </p>}
          {receiveRail==="default" && !invoicePaid && state.address && pending.receive!=="Preparing your QR code…" && <>
            <DefaultReceiveCode ark={state.address} bitcoin={boardingAddress} lnurl={lnurl}
              waitingForLightning={needsLnurl && !errors.lnurl} receipt={receiveInvoice || undefined}
              amount={lightningAmount} onAmount={setLightningAmount} onInvoice={canRegister && !pending.receive ? createInvoice : undefined}/>
            {needsLnurl && errors.lnurl && <Button variant="quiet" onClick={loadLnurl}>Retry Lightning</Button>}
          </>}
          {receiveRail === "ark" && state.address && (
            <ReceiveCode value={state.address} />
          )}
          {receiveRail === "bitcoin" && state.receiving && (
            <>
              {state.conversion&&state.conversion.phase!=="completed"&&<div className="form-stack">
                <p role="status">{state.conversion.stage}</p>
                <Button variant="primary" onClick={()=>openConversion()}>{state.conversion.phase==="needs_review"||state.conversion.phase==="review"?"Review conversion":"View conversion details"}</Button>
              </div>}
              {state.conversion?.phase==="completed"&&!!state.conversion.pending?.length&&<Button onClick={()=>openSavedConversion(state.conversion!.pending![0].id)}>View saved conversions</Button>}
              {receive && boardingAddress && <BitcoinReceiveCode key={state.sessionActor} address={boardingAddress}
                secondary={!!state.conversion && state.conversion.phase !== "completed"}
                offline={!!state.executorURL && !!state.delegationEnabled}/>}
            </>
          )}
          {receiveRail==="lightning" && newLightning && !receiveInvoice && !lightningAmount && !state.marketRecoveryRequired && (lnurl
            ? <ReceiveCode value={lnurl} label="LNURL"/>
            : !pending.receive && !pending.lnurl && !register && <Button onClick={loadLnurl}>Get Lightning QR</Button>)}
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
              {!state.receivingEnabled && (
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

            if (rail === "bitcoin" && !state.receiving)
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
        {!reviewing&&!settlingTransfer&&!transfer&&(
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
          {transfer && !transfer.observed ? (
            <div className="form-stack">
              <h3>Waiting for payment confirmation</h3>
              <strong className="amount-medium">
                {sats(transfer.amount)}
                <small> sats</small>
              </strong>
              <code>{transfer.address}</code>
              <p>
                Check whether this payment completed. This checks the saved payment without sending another.
              </p>
              <Button
                variant="primary"
                disabled={!!pending.send}
                onClick={() =>
                  void run("send", "Checking the saved payment…", () =>
                    wallet.checkPayment(transfer.id),
                  )
                }
              >
                Check payment
              </Button>
            </div>
          ) : transfer ? (
            <div className="receipt" role="status">
              <PaymentMark/>
              <h3>Bitcoin sent</h3>
              <strong>{sats(transfer.amount)} sats</strong>
              <code>{transfer.address}</code>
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
                    await wallet.send(chosenDestination().address, amount, direct?.expiresAt);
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
                    {direct&&<div><dt>Recipient</dt><dd><code>{target?.address}</code></dd></div>}
                    <div><dt>{direct?"Ark address":"Recipient"}</dt><dd><code>{destination.address}</code></dd></div>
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
                disabled={!!pending.send || !state.connected || reviewing&&!canSend || !destinationCurrent || !!amountIssue || !amount || choiceRequired || !destination}
              >
                {reviewing ? `Send ${amount} sats` : "Review payment"}
              </Button>
              <Button
                variant="quiet"
                disabled={!!pending.send}
                onClick={() => {if(reviewing){setReview(false);setDirect(undefined);}else setSend(false);}}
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
          {newLightning&&!transfer&&target?.lnurl&&(!selectedLightningReceipt||selectedLightningReceipt.phase==="paused"&&!selectedLightningReceipt.id)&&send&&
            <LnurlPayment key={JSON.stringify([recipient,state.accountID,state.sessionActor,state.address])} state={state} target={target.address}
              allowArk={destinations.length===1&&!/^(bitcoin|lightning):/i.test(recipient.trim())}
              disabled={!!pending.send||!destinationCurrent||!!state.marketRecoveryRequired||!!direct}
              onArk={payment=>{setDirect(payment);setReview(true);}}
              onInvoice={invoice=>void run("send","Checking Lightning invoice and fee…",()=>wallet.quoteLightning(invoice,target.address))}/>}
          {newLightning&&!target?.lnurl&&!selectedLightningReceipt && (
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

// Keep the paid address local to this view. Closing or switching rails also
// discards a late reply, without changing the unified QR or Lightning binding.
function BitcoinReceiveCode({address,secondary,offline}:{address:string;secondary:boolean;offline:boolean}){
  const [request,setRequest]=useState<"pending"|{address:string}|{error:string}>();
  async function prepare(){
    setRequest("pending");
    try {
      const {offlineAddress}=await wallet.offlineDeposit();
      if(!offlineAddress)throw new Error("Offline address unavailable.");
      setRequest({address:offlineAddress});
    } catch(error) {
      setRequest({error:error instanceof Error?error.message:"Offline address unavailable."});
    }
  }
  const variant=secondary?"secondary":"primary";
  const limit=sats(String(executorMaxFeeSats));
  if(request==="pending")return <p role="status">Preparing offline address…</p>;
  if(request)return <>
    {"error" in request ? <Notice tone="danger">{request.error}</Notice>
      : <ReceiveCode value={`bitcoin:${request.address}`} variant={variant} caption={`Offline address · Up to ${limit} sats per conversion.`}/>}
    <Button variant="quiet" onClick={()=>setRequest(undefined)}>Use regular address</Button>
  </>;
  return <>
    <ReceiveCode value={`bitcoin:${address}`} variant={variant}
      caption="Keep Arket open after confirmation. Only free conversions run automatically."/>
    {offline && <Disclosure title="Receive while Arket is closed">
      <p>Allow the Ark operator to sign conversions for deposits to a separate address, up to {limit} sats in fees per deposit. This address keeps its terms even if you pause conversion.</p>
      <Button onClick={()=>void prepare()}>Get offline address</Button>
    </Disclosure>}
  </>;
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
