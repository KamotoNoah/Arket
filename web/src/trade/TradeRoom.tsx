import {CHAIN} from "../deployment";
import {diagnosticStage} from "../diagnostics/tap";
import {captureTradeReview,tradeReviewIsCurrent,type TradeReview} from "./signing";
import {formatWindow,timeLeft} from "../ui/time";
import {satsForFiat,quotedOfferRange,currencyMinor,minorText,paymentMethod,inactiveDraft,expiredOffer,premiumLabel,adjustedRate,type ExchangeRate,type OfferTerms} from "./catalog";
import type {fetchRate} from "./client";
import {takeRateUsable,verifyRate} from "./rates";
import {useEffect, useLayoutEffect, useMemo, useRef, useState,type ComponentProps,type ReactNode} from "react";
import type { WalletState } from "../wallet/types";
import { FinancialBusy, FinancialPending, PublishRefusal, WalletPaymentPending } from "../wallet/types";
import {
  details,retiredTradeHeld,escrowRenewalPolicy,
  contributionTotal,
  fundingContributions,
  canCancelEarly,
  makerPenalty,makerTimeoutSplit,disputeWindowOpen,fundingClosurePlan,earlyReturnSummary,postMatchPairing,sellerPrincipalApproved,
  roleOf,
  rulingSigner,
  requiredRulingExecutor,
  rulingConsent,
  rulingUsesBitcoin,
  selectTradeAmount,
  validateTradePolicy,
  type TradeDetails,
} from "./model";
import { sats, fiat, POLICY, type Trade } from "../protocol";
import { Persona, freshPersonaAppearance } from "../ui/Persona";
import { closedTrade,agreedTimePassed,fundingWaiting,estimatedTrade,tradePeople,tradeRoomStatus } from "./view";
import {DeadlineChip,TradeWorking} from "./TradeNavigation";
import {useNow} from "../ui/time";
import { Button, Dialog, Disclosure, Empty, Field, HelpTip, Notice } from "../ui/controls";
import { Check, MessageSquare } from "lucide-react";
import { feedbackCue, feedbackHaptic } from "../ui/feedback";
import {DisputePayouts} from "./DisputeAllocation";
import {depositSats,allocateContributions,validFundingWindow} from "./terms";
import {OfferAvailabilityControls,type OfferAvailability} from "./TradeLists";
import {TradeSigningReview} from "./SigningReview";
import {PaymentTerms,MethodChoices} from "./PaymentMethod";

export type TradeRoomActions = Pick<typeof import("../wallet/client").wallet,
  "tradeIdentity" | "prepareTrade" | "prepareMarketplace" | "tradeAction" | "escrowRenewal" | "tradeChat" | "sendTradeChat" | "tradeEvidence" | "bitcoinDisputeDelivery" | "bitcoinDisputeState" | "bitcoinDispute">;

type ChatMessage=NonNullable<import("../wallet/types").WalletReply["messages"]>[number];
export type ChatHistoryCache=Map<string,{rows:ChatMessage[];cursor:string;scope:string}>;
export type ChatDraft={text:string;saving?:boolean;pending?:ChatMessage[];refused?:ChatMessage[];error?:string};
const emptyChatDraft:ChatDraft={text:""};

function offerDuration(seconds:number,adjective=false){
  const [value,unit]=seconds%86400===0?[seconds/86400,"day"]:seconds%3600===0?[seconds/3600,"hour"]:[seconds/60,"minute"];
  return adjective?`${value}-${unit}`:`${value} ${unit}${value===1?"":"s"}`;
}

const statusText=(message?:string)=>message&&<span key={message} className="trade-status-transition progress-status-text">{message}</span>;
const verifiedMilestone=(label?:string)=>label&&<span key={label} className="trade-status-milestone progress-status-text"><Check size={15} aria-hidden="true"/>{label}</span>;

function TradeProgress({message,milestone,id,label,working=true,className=""}:{
  message?:string;
  milestone?:string;
  id?:string;
  label?:string;
  working?:boolean;
  className?:string;
}){
  return (
    <div className={`trade-action-feedback ${className}`}>
      <p id={id} className="trade-next-action trade-progress-copy" role="status">
        {verifiedMilestone(milestone)}
        {statusText(message)}
      </p>
      {working && <TradeWorking label={label}/>}
    </div>
  );
}

export function TradeRoom(props: Omit<ComponentProps<typeof ReadyTradeRoom>,"terms">) {
  const {trade,ownActor}=props;
  const terms=useMemo(()=>{
    try {
      const parsed=details(trade);
      if(!closedTrade(trade,ownActor,parsed))validateTradePolicy(trade,parsed);
      return parsed;
    } catch { return undefined; }
  },[trade,ownActor]);
  if(!terms)return <Empty title="Saved trade needs review">
    Its terms don’t meet the current trade rules. Any reserved funds stay reserved while the outcome is unknown.
  </Empty>;
  return <ReadyTradeRoom {...props} terms={terms}/>;
}

function ReadyTradeRoom({
  wallet,
  readRate,
  trade,
  terms:d,
  preferredMethod,
  state,
  ownActor,
  onTrade,
  onActor,
  onWallet,
  onEditOfferTiming,
  chatRevision,
  chatDraft,
  chatHistory,
  updateChatDraft,
  visible=true,
  connectionProblem=false,
  receivedAt,
  availability,
  available=true,
  closeReview,
  at,
  renderBitcoinDispute,
}: {
  wallet: TradeRoomActions;
  readRate: typeof fetchRate;
  trade: Trade;
  terms: TradeDetails;
  preferredMethod?:string;
  state: WalletState;
  ownActor?: string;
  onTrade: (t: Trade) => void;
  onActor: (actor: string) => void;
  onWallet: () => void;
  onEditOfferTiming?:(trade:Trade,changes?:Partial<Pick<OfferTerms,"publicDuration"|"paymentOptions">>)=>void;
  chatRevision: number;
  chatDraft?:ChatDraft;
  chatHistory?:ChatHistoryCache;
  updateChatDraft?:(update:(old:ChatDraft)=>ChatDraft)=>void;
  visible?:boolean;
  connectionProblem?:boolean;
  receivedAt: number;
  availability:OfferAvailability;
  available?:boolean;
  closeReview?:string;
  at?:number;
  renderBitcoinDispute?:(props:ComponentProps<typeof import("../wallet/BitcoinDispute").BitcoinDisputeImport>)=>ReactNode;
}) {
  const readOnly=retiredTradeHeld(trade);
  const nextFundingChange=d.fundingDeadline&&d.fundingDeadline*1000>Date.now()?d.fundingDeadline:undefined;
  const deadline=trade.state==="draft"?d.draftExpiresAt:["listed","paused"].includes(trade.state)?d.publicUntil:nextFundingChange??(trade.state==="matched"?d.fundingDeadline:d.deadline);
  const clock=useNow(at===undefined&&(deadline||d.publicUntil||d.draftExpiresAt)?30_000:0,
    at===undefined?((deadline?deadline*1000:undefined)):undefined);
  const now=at??clock;
  // The chat deadline leaves an authenticated payment report and release available.
  const agreedTimeElapsed=["funded","payment_sent"].includes(trade.state)&&agreedTimePassed(trade,now,d);
  const conversationScope=JSON.stringify([state.sessionActor,ownActor,trade.id,d.generation,trade.maker,trade.taker]);
  const chatScope = `${conversationScope}:${trade.state}:${d.locks.map(l=>`${l.txid}:${l.vout}`).join(",")}`;
  const actor = ownActor ?? "";
  const isParticipant=!!ownActor&&(ownActor===trade.maker||ownActor===trade.taker);
  const evidenceSubmitted = !!d.evidence?.[actor];
  const [renewalFeeReview,setRenewalFeeReview]=useState<{id:string;fee:number;change:number;trade:string;revision:string;session?:string}>();
  const [openedBitcoin,setOpenedBitcoin]=useState<string>();
  const [dismissedCancellation,setDismissedCancellation]=useState<string>();
  const [showRenewalReview,setShowRenewalReview]=useState(false);
  const [renewalFeedback,setRenewalFeedback]=useState<{trade:string;message:string}>();
  const [working, setWorking] = useState(""),
    [checkError, setCheckError] = useState<{id:string;revision:string;error:Error}>(),
    [tick, setTick] = useState(0);
  const error=checkError?.id===trade.id&&checkError.revision===trade.revision?checkError.error:undefined;
  const progress=state.tradeFeedback?.[trade.id]??(state.tradeProgress?.id===trade.id?state.tradeProgress:undefined);
  const busy=!!working||!!progress?.pending;
  const [actionError, setActionError] = useState<{
    error: Error;
    fundingAction?: "publish"|"match"|"lock";
    earlyAction?:"cancel_early"|"return_cancelled";
    defaultClosure?:boolean;
    cancellationRevision?: string;
    publication?:{revision:string;generation:string};
  }>();
  const [localDraft,setLocalDraft]=useState(emptyChatDraft);
  const draft=chatDraft??localDraft,updateDraft=updateChatDraft??setLocalDraft;
  // Only restore a previously verified live view on remount. A changed
  // participant, generation, state or lock set must pass admission again.
  const [restored]=useState(()=>{
    if(!state.sessionActor||!isParticipant||d.dispute||!state.connected)return;
    const entry=chatHistory?.get(trade.id);
    return entry?.scope===chatScope?entry:undefined;
  });
  const [transcript,setTranscript]=useState<ChatMessage[]>(restored?.rows??[]);
  const messages=useMemo(()=>draft.pending?.length
    ? [...transcript,...draft.pending.filter(message=>!transcript.some(row=>row.id===message.id))]
    : transcript,[transcript,draft.pending]);
  const [selectedMethod,setSelectedMethod]=useState(d.taker || d.paymentMethods.length===1 ? d.paymentMethod : preferredMethod && d.paymentMethods.includes(preferredMethod)?preferredMethod:"");
  const fundingTermsAvailable=!readOnly&&trade.policy_id===POLICY&&!!d.directFunding&&validFundingWindow(d.directFunding.fundingWindow);
  const offerAvailable=available&&trade.state==="listed"&&fundingTermsAvailable&&!expiredOffer(trade,now);
  const currentOfferAvailability=useRef(offerAvailable);
  currentOfferAvailability.current=offerAvailable;
  const [confirmation,setConfirmation]=useState<TradeReview>();
  const [acceptedReview,setAcceptedReview]=useState<TradeReview>();
  const [defaultReview,setDefaultReview]=useState<{consent:TradeReview;makerTimeout:boolean}>();
  const currentActor=useRef(actor);
  currentActor.current=actor;
  const [selectedAmount,setSelectedAmount]=useState<string>();
  useEffect(()=>setSelectedAmount(undefined),[trade.id]);
  useEffect(()=>{if(offerAvailable&&confirmation?.action==="match")void wallet.prepareTrade(trade).catch(()=>{});},[offerAvailable,confirmation?.action,trade.id,d.generation,state.sessionActor]);
  const [marketRate,setMarketRate]=useState<ExchangeRate>(),[rateError,setRateError]=useState(""),[rateLoading,setRateLoading]=useState(false),[rateTick,setRateTick]=useState(0);
  const [renewOfferQuote,setRenewOfferQuote]=useState<{trade:Trade;rate:ExchangeRate;amount:bigint}>();
  async function reviewReturnedOffer(){
    setActionError(undefined);
    setWorking("Checking renewal…");
    try{
      const rate=await readRate(trade.fiat_currency,new AbortController().signal);
      verifyRate(rate,d.arbiter,true);
      if(current.current.id!==trade.id||current.current.revision!==trade.revision)return;
      const quote={trade,rate,amount:depositSats(BigInt(satsForFiat(trade.maximum_fiat_minor!,rate,d.premiumBps)))};
      if(trade.state==="withdrawn")setRenewOfferQuote(quote);
      else await renewReturnedOffer(quote);
    }catch(error){setActionError({error:error instanceof Error?error:new Error("Could not check the renewal.")});}
    finally{setWorking("");}
  }
  async function renewReturnedOffer(quote=renewOfferQuote){
    if(!quote||current.current.id!==quote.trade.id||current.current.revision!==quote.trade.revision)return;
    feedbackCue("commit");
    setRenewOfferQuote(undefined);setWorking("Renewing offer…");
    try{
      await wallet.prepareMarketplace();
      const reply=await wallet.tradeAction({trade:quote.trade,action:"renew_offer",rate:quote.rate});
      if(reply.trade&&current.current.id===quote.trade.id)onTrade(reply.trade);
    }catch(error){
      setActionError({error:error instanceof Error?error:new Error("Could not renew the offer.")});
      feedbackCue("reject");
    }
    finally{setWorking("");}
  }
  function refreshMatchPrice(){
    setMarketRate(undefined);
    setRateTick(n=>n+1);
  }
  const agingQuote=!!marketRate&&!takeRateUsable(marketRate,at);
  useEffect(()=>{
    if(agingQuote&&visible&&offerAvailable&&!busy)refreshMatchPrice();
  },[agingQuote,visible,offerAvailable,busy]);
  useEffect(()=>{
    if(!offerAvailable||isParticipant)return;
    const abort=new AbortController();setRateLoading(true);setRateError("");
    readRate(trade.fiat_currency,abort.signal).then(value=>{if(abort.signal.aborted)return;verifyRate(value,d.arbiter,true,at);
      if(!takeRateUsable(value,at))throw new Error("Waiting for a newer exchange rate. Try again shortly.");
      setMarketRate(value);}).catch(e=>{if(!abort.signal.aborted)setRateError(e.message);}).finally(()=>{if(!abort.signal.aborted)setRateLoading(false);});
    return ()=>abort.abort();
  },[trade.id,offerAvailable,trade.fiat_currency,isParticipant,state.sessionActor,rateTick,at]);
  const [evidenceError, setEvidenceError] = useState("");
  const [statement, setStatement] = useState(""),
    [chatDisclosure, setChatDisclosure] = useState<"all" | "none">("all"),
    [candidateAppearance, setCandidateAppearance] = useState(freshPersonaAppearance);
  const [chatEpoch, setChatEpoch] = useState<string|undefined>(restored?.scope);
  const history=useMemo(()=>{
    const saved=restored?.scope===chatScope?restored:undefined;
    return {cursor:saved?.cursor,loaded:!!saved,revision:-1,tick:-1,connected:false};
  },[conversationScope]);
  const chatReady = chatEpoch === chatScope;
  const recovery = useRef(state);
  recovery.current = state;
  const [chatError, setChatError] = useState(""),
    [chatTick, setChatTick] = useState(0);
  const chatWork=useMemo(()=>({
    closed:false,running:false,again:false,attempt:0,
    opening:undefined as {view:string;revision:number;tick:number}|undefined,
    timer:undefined as ReturnType<typeof setTimeout>|undefined,
  }),[chatScope]);
  const currentChat=useRef(chatWork);currentChat.current=chatWork;
  function retryChat() {
    clearTimeout(chatWork.timer);
    chatWork.timer=setTimeout(()=>{
      chatWork.timer=undefined;
      if(!chatWork.closed)setChatTick(n=>n+1);
    },Math.min(500*2**chatWork.attempt++,5000));
  }
  const clickStart = useRef(0),
    [feedbackMs, setFeedbackMs] = useState(0);
  const journey=useRef<{id:string;take?:number;matched?:number;release?:number}>({id:trade.id});
  const actionArea = useRef<HTMLDivElement>(null);
  const observedAfterClick = useRef<Record<string, number>>({}),
    phaseAt = useRef<Record<string, number>>({});
  const messageList = useRef<HTMLDivElement>(null),
    atBottom = useRef(true);
  useLayoutEffect(() => {
    if (atBottom.current && messageList.current)
      messageList.current.scrollTop = messageList.current.scrollHeight;
  }, [messages, chatReady]);
  useLayoutEffect(() => {
    if (receivedAt && actionArea.current)
      actionArea.current.dataset.updateCommitMs = String(
        performance.now() - receivedAt,
      );
  }, [trade, receivedAt]);
  useLayoutEffect(() => {
    if (!actionArea.current) return;
    for (const phase of [
      `state:${trade.state}`,
      `locks:${d.locks.length}`,
      ...(chatReady ? ["chat"] : []),
    ]) {
      phaseAt.current[phase] ??= Date.now();
      if (clickStart.current)
        observedAfterClick.current[phase] ??=
          performance.now() - clickStart.current;
    }
    actionArea.current.dataset.observedAfterClickMs = JSON.stringify(
      observedAfterClick.current,
    );
    actionArea.current.dataset.phaseAt = JSON.stringify(phaseAt.current);
  }, [trade, chatReady]);
  useLayoutEffect(() => {
    if (busy && clickStart.current && observedAfterClick.current.feedback===undefined){
      const elapsed=performance.now()-clickStart.current;observedAfterClick.current.feedback=elapsed;setFeedbackMs(elapsed);
    }
  }, [busy]);
  useLayoutEffect(() => {
    if (clickStart.current && messages.at(-1)?.pending)
      setFeedbackMs(performance.now() - clickStart.current);
  }, [messages]);
  const syncing = useRef(false),
    requested = useRef(false),
    requestedRevision = useRef(-1n),
    attempt = useRef(0),
    retry = useRef<ReturnType<typeof setTimeout>>(undefined);
  const {role,closed,sellerSecured,active,canChat,chatView,stage,securing}=tradeRoomStatus(trade,d,actor,visible,chatReady,evidenceSubmitted);
  const currentChatView=useRef(chatView);currentChatView.current=chatView;
  const current = useRef(trade);
  current.current = trade;
  const previouslyClosed = useRef(closed);
  useEffect(() => {
    const before = previouslyClosed.current;
    previouslyClosed.current = closed;
    if (
      !before &&
      closed &&
      document.visibilityState === "visible" &&
      !!actionArea.current?.getClientRects().length
    )
      feedbackHaptic(trade.state==="completed"?"confirm":"tick");
  }, [closed,trade.state]);
  useEffect(() => {
    if (d.ruling && rulingConsent(trade, actor)) setActionError(undefined);
    const publication=actionError?.publication;
    if(publication&&d.generation===publication.generation&&BigInt(trade.revision)>BigInt(publication.revision)&&
      (trade.state==="listed"||trade.state==="paused")&&d.locks.some(lock=>lock.role==="maker_bond"))setActionError(undefined);
    // A lost decline/retract reply can outlive the observed end of cancellation.
    // Clear only that obsolete message; unrelated approval errors remain visible.
    if (
      actionError?.cancellationRevision &&
      BigInt(trade.revision) > BigInt(actionError.cancellationRevision) &&
      trade.state !== "cancelling" &&
      !d.cancellation
    )
      setActionError(undefined);
  }, [trade.revision, actor, actionError]);
  const syncScope = useRef({ id: trade.id, session: state.sessionActor, mounted: true });
  useEffect(() => {
    syncScope.current = { id: trade.id, session: state.sessionActor, mounted: true };
    let alive = true;
    if (!ownActor) void wallet.tradeIdentity(trade.id).then((person) => {
      if (alive) onActor(person.actor);
    });
    return () => {
      alive = false;
      syncScope.current.mounted = false;
      syncing.current = false;
      requested.current = false;
      requestedRevision.current = -1n;
      clearTimeout(retry.current);
    };
  }, [trade.id,state.sessionActor]);
  // Progress emitted by this check is display feedback. Its own busy/idle
  // transition cannot invalidate the reply or bypass a failed check's backoff.
  const foregroundAction=!!working||!!progress?.pending&&!syncing.current;
  useEffect(() => {
    if (readOnly || !actor || !role || foregroundAction || closed || trade.state === "matched" || trade.state==="releasing"&&role==="seller") return;
    const syncRev = state.tradeSync?.id === trade.id ? BigInt(state.tradeSync.revision) : -1n;
    const currentRev = BigInt(trade.revision) > syncRev ? BigInt(trade.revision) : syncRev;
    if (syncing.current) {
      requested.current = true;
      if (currentRev > requestedRevision.current) requestedRevision.current = currentRev;
      return;
    }
    clearTimeout(retry.current); // A fresh hint supersedes the old retry timer.
    syncing.current = true;
    requested.current = false;
    requestedRevision.current = currentRev;
    const scope = syncScope.current;
    const isAlive = () => scope.mounted && syncScope.current === scope && current.current.id === scope.id && recovery.current.sessionActor === scope.session;
    void wallet
      .tradeAction({trade, action:"sync"})
      .then((reply) => {
        if(!isAlive())return;
        attempt.current = 0;
        if (reply.trade) {
          if (BigInt(reply.trade.revision) >= requestedRevision.current || closedTrade(reply.trade, actor)) requested.current = false;
          onTrade(reply.trade);
        }
        setCheckError(undefined);
      })
      .catch((e) => {
        if(!isAlive())return;
        if(e instanceof FinancialBusy){attempt.current=0;setCheckError(undefined);return;}
        const failure =
          e instanceof Error
            ? e
            : new Error("This trade is saved. Try loading it again.");
        setCheckError({id:trade.id,revision:trade.revision,error:failure});
        clearTimeout(retry.current);
        if (!/invalid: event too large|banned:/.test(failure.message))
          retry.current = setTimeout(
            () => setTick((n) => n + 1),
            Math.min(500 * 2 ** attempt.current++, 60000),
          );
      })
      .finally(() => {
        if (syncScope.current === scope) syncing.current = false;
        if (isAlive() && requested.current) setTick((n) => n + 1);
      });
  }, [trade.id, trade.revision, trade.state, actor, foregroundAction, tick,state.sessionActor,state.tradeSync?.id===trade.id?state.tradeSync.revision:undefined]);
  useEffect(() => {
    chatWork.closed=false;
    return ()=>{chatWork.closed=true;clearTimeout(chatWork.timer);};
  },[chatWork]);
  useEffect(() => {
    if(!chatView){
      history.revision=-1;
      chatWork.again=false;
      clearTimeout(chatWork.timer);chatWork.timer=undefined;
      return;
    }
    if(chatWork.running){
      // handleTradeCommand always connects before reading chat. The initial
      // connection alone cannot invalidate that read. Keep hints and retries.
      const initial=chatWork.opening;
      if(initial&&state.connected&&initial.view===chatView&&initial.revision===chatRevision&&initial.tick===chatTick){
        chatWork.opening=undefined;
        return;
      }
      chatWork.again=true;
      return;
    }
    const working=()=>!chatWork.closed&&currentChat.current===chatWork;
    const showing=()=>working()&&chatView!==undefined&&currentChatView.current===chatView;
    clearTimeout(chatWork.timer);chatWork.timer=undefined;
    chatWork.running=true;chatWork.again=false;
    chatWork.opening=!history.loaded&&!state.connected&&state.preparation?.phase==="connecting"
      ? {view:chatView,revision:chatRevision,tick:chatTick}:undefined;
    const admissionOnly=history.loaded&&!d.dispute&&history.revision===chatRevision&&history.tick===chatTick&&history.connected===state.connected;
    void wallet
      .tradeChat(trade,d.dispute?undefined:history.cursor,admissionOnly)
      .then((reply) => {
        if(!working())return;
        chatWork.attempt=0;
        if(!showing())return;
        if(admissionOnly){setChatEpoch(chatScope);setChatError("");return;}
        history.revision=chatRevision;history.tick=chatTick;history.connected=state.connected;
        const rows=reply.messages??[],confirmed=new Set(rows.map(row=>row.id));
        const append=history.loaded&&!d.dispute;
        history.loaded=true;
        if(rows.length)history.cursor=rows[rows.length-1].id;
        const seen=new Set(transcript.map(row=>row.id));
        const next=!append?rows:rows.length?[...transcript,...rows.filter(row=>!seen.has(row.id))]:transcript;
        setTranscript(next);
        if(chatHistory){
          chatHistory.delete(trade.id);
          if(chatView==="live"&&!d.dispute&&history.cursor&&state.sessionActor){
            chatHistory.set(trade.id,{scope:chatScope,cursor:history.cursor,rows:next.slice(-100)});
            if(chatHistory.size>2)chatHistory.delete(chatHistory.keys().next().value!);
          }
        }
        updateDraft(old=>old.pending?.some(message=>confirmed.has(message.id))
          ? {...old,pending:old.pending.filter(message=>!confirmed.has(message.id))}
          : old);
        setChatEpoch(chatScope);
        setChatError("");
      })
      .catch(() => {
        if(!working())return;
        if(showing())setChatError("Could not refresh the conversation. Retrying automatically.");
        if(currentChatView.current)retryChat();
      })
      .finally(() => {
        chatWork.running=false;
        if(working()&&chatWork.again&&chatWork.timer===undefined)setChatTick(n=>n+1);
      });
  },[chatView,chatRevision,chatTick,chatWork,state.connected]);
  async function run(
    action:
      | "publish"
      | "match"
      | "lock"
      | "paid"
      | "release"
      | "withdraw"
      | "cancel_early"
      | "return_cancelled"
      | "renew_escrow"
      | "cancel"
      | "decline"
      | "retract"
      | "refund"
      | "dispute"
      | "accept_ruling"
      | "sync",
    review?:TradeReview,
    fundingClosure=false,
  ) {
    clickStart.current = performance.now();
    observedAfterClick.current = {};
    if(action==="match"){journey.current={id:trade.id,take:clickStart.current};diagnosticStage("trade.takeConfirm",clickStart.current);}
    if(action==="release")journey.current={id:trade.id,release:clickStart.current};
    setWorking({
      publish:"Preparing your deposit…",match:"Locking your funds…",lock:"Locking your trade funds...",
      paid:"Reporting your payment...",release:"Releasing Bitcoin...",withdraw:"Returning your deposit...",
      cancel_early:"Cancelling the trade...",return_cancelled:"Returning your funds...",
      cancel:"Sending your cancellation request...",decline:"Declining cancellation...",retract:"Withdrawing your request...",
      renew_escrow:"Approving escrow renewal…",refund:"Returning the locked funds...",dispute:"Opening the dispute...",accept_ruling:"Approving the dispute payment...",sync:"Checking this trade...",
    }[action]);
    setCheckError(undefined);
    setActionError(undefined);
    const before = review?.trade??current.current,session=recovery.current.sessionActor;
    try {
      if(action==="match"&&!currentOfferAvailability.current)throw new Error("This offer is no longer available.");
      if (action !== "sync") feedbackCue("commit");
      if(!['paid','decline','retract','sync'].includes(action))
        await wallet.prepareMarketplace();
      if(review&&(!tradeReviewIsCurrent(review,current.current,currentActor.current,recovery.current.sessionActor)||review.action==="match"&&!currentOfferAvailability.current)){
        throw new Error("This trade changed. Review the updated terms before trying again.");
      }
      if(review?.action==="match"&&!takeRateUsable(review.terms.acceptedRate,at)){
        setConfirmation(review);
        refreshMatchPrice();
        return;
      }
      const reply = review?.action==="match"
        ? await wallet.tradeAction({trade:current.current,action,appearance:review.choice.appearance,fiat:before.fiat_minor,
            rate:review.terms.acceptedRate,paymentMethod:review.choice.method,
            acceptedDescription:acceptedReview===review&&review.terms.contractDescription?review.terms.makerConsent.signature:undefined})
        : await wallet.tradeAction({trade:before,action,fundingClosure});
      if (reply.trade&&recovery.current.sessionActor===session) onTrade(reply.trade);
    } catch (e) {
      const failure =
        e instanceof Error ? e : new Error("This action is saved. Check its result before starting another.");
      if (action === "sync" || failure instanceof FinancialPending) {
        setCheckError({id:before.id,revision:before.revision,error:failure});
      } else {
        setActionError({
          error: failure,
          ...(action==="publish"||action==="match"||action==="lock"?{fundingAction:action}:{}),
          ...(action==="publish"?{publication:{revision:before.revision,generation:details(before).generation}}:{}),
          ...(fundingClosure?{defaultClosure:true}:{}),
          ...(["cancel_early","return_cancelled"].includes(action)?{earlyAction:action as "cancel_early"|"return_cancelled"}:{}),
          ...(action === "decline" || action === "retract"
            ? { cancellationRevision: before.revision }
            : {}),
        });
        feedbackCue("reject");
      }
    } finally {
      setWorking("");
    }
  }
  async function shareEvidence() {
    clickStart.current = performance.now();
    observedAfterClick.current = {};
    setWorking("Sending your statement...");
    setEvidenceError("");
    setCheckError(undefined);
    try {
      feedbackCue("commit");
      const reply = await wallet.tradeEvidence(
        current.current,
        statement,
        chatDisclosure,
      );
      if (reply.trade) onTrade(reply.trade);
      setStatement("");
      feedbackCue("success");
    } catch (e) {
      setEvidenceError(
        e instanceof Error
          ? e.message
          : "Your statement is saved. Try sending it again.",
      );
      feedbackCue("reject");
    } finally {
      setWorking("");
    }
  }
  async function paidRenewal(review?:NonNullable<typeof renewalFeeReview>,approving=false){
    const selected=current.current,session=recovery.current.sessionActor;
    if(review&&(review.trade!==selected.id||review.revision!==selected.revision||review.session!==session))return;
    if(review)feedbackCue("commit");
    checkedRenewal.current=JSON.stringify([session,selected.id,selected.revision]);
    if(review||approving)setWorking(review?"Approving escrow renewal…":"Checking escrow…");
    setRenewalFeedback(undefined);
    try{
      await wallet.prepareMarketplace();
      if(recovery.current.sessionActor!==session||current.current.id!==selected.id)return;
      const reply=await wallet.escrowRenewal(selected,review?.id);
      if(recovery.current.sessionActor!==session||current.current.id!==selected.id)return;
      if(reply.trade){setRenewalFeeReview(undefined);onTrade(reply.trade);}
      else if(reply.renewalFeeReview?.id){
        if(current.current.revision!==selected.revision)return;
        setRenewalFeeReview({...reply.renewalFeeReview,trade:selected.id,revision:selected.revision,session});
        setShowRenewalReview(approving);
      }else if(approving&&current.current.revision===selected.revision)ask("accept_ruling");
    }catch(error){
      if(recovery.current.sessionActor===session&&current.current.id===selected.id){
        setRenewalFeeReview(undefined);
        if(review)feedbackCue("reject");
        setRenewalFeedback({trade:selected.id,message:error instanceof Error?error.message:"Could not check escrow renewal."});
      }
    }finally{if(review||approving)setWorking("");}
  }
  async function send() {
    const value=draft.text;
    if(!value.trim()||draft.saving)return;
    feedbackCue("send");
    clickStart.current=performance.now();observedAfterClick.current={};
    updateDraft(old=>({...old,saving:true,error:undefined}));
    try{
      const {id}=await wallet.sendTradeChat(trade,value,result=>{
        updateDraft(old=>{
          const pending=old.pending??[],message=pending.find(row=>row.id===result.id);
          if(!message)return old;
          if(result.status==="delivered")
            return {...old,pending:pending.map(row=>row.id===result.id?{...row,pending:false}:row)};
          return {...old,pending:pending.filter(row=>row.id!==result.id),error:result.message,
            ...(old.text?{refused:[...(old.refused??[]),message]}:{text:value})};
        });
        if(result.status==="delivered"&&!chatWork.closed&&currentChat.current===chatWork&&currentChatView.current)setChatTick(n=>n+1);
      });
      updateDraft(old=>({...old,saving:false,text:old.text===value?"":old.text,
        pending:[...(old.pending??[]),{id,actor,text:value.trim(),pending:true}]}));
    }catch{
      if(!chatWork.closed&&currentChat.current===chatWork)feedbackCue("reject");
      updateDraft(old=>({...old,saving:false,error:"Message couldn't be saved. Edit it or try sending again."}));
    }
  }
  const pendingFunding = Object.keys(d.funding ?? {}).length > 0;
  const fundingWindowClosed=trade.state==="matched"&&!!d.fundingDeadline&&now>=d.fundingDeadline*1000;
  const waitingForMakerPairing=postMatchPairing(d)&&trade.state==="matched"&&!d.makerBondPaired&&!d.outcome;
  const buyerAutoPair=waitingForMakerPairing&&actor===trade.maker&&!!d.directFunding?.autoPairBuyer;
  const sellerSecureReview=waitingForMakerPairing&&actor===trade.maker&&role==="seller";
  const continuingSellerPrincipal=trade.state==="matched"&&actor===trade.maker&&d.makerBondPaired&&
    !d.locks.some(lock=>lock.role==="principal")&&sellerPrincipalApproved(trade,d);
  const closurePlan=fundingClosurePlan(trade,actor,now,d);
  const makerTimeoutAvailable=!!closurePlan?.details.makerTimeout;
  const targets =
    role && (!waitingForMakerPairing||sellerSecureReview) && !d.outcome && ["draft", "matched"].includes(trade.state)
      ? fundingContributions(trade, actor, d)
      : [];
  const lockAmount = contributionTotal(targets);
  const needsFunding = targets.length > 0;
  // Display scope comes from the current funding owner. Pairing progress must
  // still allow a separate, explicitly reviewed principal approval to queue.
  const ownFundingPending=!!d.funding?.[actor]||!!(progress?.pending&&progress.funding);
  // Display only: the next move is ours, so our face is Attentive and theirs is
  // Curious. It grants no authority and changes no state.
  const myTurn =
    needsFunding ||
    (role === "buyer" && trade.state === "payment_sent") ||
    (role === "seller" && ["funded", "payment_sent"].includes(trade.state));
  const retryMatch = offerAvailable && !role;
  const approvedFunding = continuingSellerPrincipal && !fundingWindowClosed;
  const fundingBlocked = approvedFunding ? progress?.blocked : undefined;
  const workerFailure = progress?.error;
  const failure = actionError?.error || (error instanceof FinancialPending||workerFailure||!connectionProblem
    ? error || (progress?.error?new Error(progress.error):undefined) : undefined);
  const checking = failure instanceof FinancialPending;
  const continueTake = retryMatch && !!d.directFunding && checking;
  const retryFunding = actionError?.fundingAction === (trade.state==="draft"?"publish":"lock") &&
    needsFunding && !fundingWindowClosed && !continuingSellerPrincipal && !d.funding?.[actor]
    ? actionError.fundingAction : undefined;
  const publishIssue=retryFunding==="publish"&&failure instanceof PublishRefusal?failure.issue:undefined;
  const editTiming=publishIssue?.kind==="timing"&&onEditOfferTiming&&
    actionError?.publication?.revision===trade.revision&&!inactiveDraft(trade,now);
  const suggestion=publishIssue?.kind==="timing"?publishIssue.suggestion:undefined;
  const publishWaiting=checking&&trade.state==="draft";
  const publishFeedback=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const notice=publishFeedback.current;
    if(!visible||!notice)return;
    notice.focus({preventScroll:true});
    notice.scrollIntoView({block:"center",behavior:"instant"});
  },[publishIssue,publishWaiting,visible]);
  const retryAcceptance = retryMatch && actionError?.fundingAction==="match";
  const needsRulingConsent =
    !!role &&
    !!d.ruling &&
    rulingSigner(trade, role, d) &&
    !rulingConsent(trade, actor, d);
  const {own:ownPerson,peer:peerPerson}=tradePeople(trade,actor,d);
  const shownPeer = role ? peerPerson : d.maker;
  const taking=!role&&offerAvailable;
  const rangeOffer=d.minimumFiat!==trade.maximum_fiat_minor;
  const liveRange=taking&&marketRate?.currency===trade.fiat_currency?quotedOfferRange(d.minimumFiat,trade.maximum_fiat_minor!,marketRate,d.premiumBps??0,trade.maker_bond_sats,trade.maker_role==="seller"):undefined;
  const enteredAmount=selectedAmount??minorText(liveRange?.minimum??d.minimumFiat,trade.fiat_currency);
  let quote:Trade|undefined=taking?undefined:trade,selectedFiat:string|undefined,selectionError="";
  if(taking)try{
    selectedFiat=rangeOffer?currencyMinor(enteredAmount,trade.fiat_currency):d.minimumFiat;
    if(!marketRate)throw new Error(rateError||"Getting the current exchange rate…");
    quote=selectTradeAmount(trade,selectedFiat,marketRate,d);
  }catch(e){selectionError=e instanceof Error?e.message:"Check the selected amount.";}
  const ownBitcoinAddress=role&&(role===trade.maker_role?d.maker:d.taker)?.bitcoinAddress;
  const awarded=d.allocation?allocateContributions(d.locks,d.allocation):undefined;
  const disputeOpener = d.dispute?.command.actor;
  const disputeOpenerRole = disputeOpener
    ? roleOf(trade, disputeOpener)
    : undefined;
  let submittedDisclosure: "all" | "none" | undefined;
  try {
    const value = JSON.parse(
      d.evidence?.[actor]?.command.payload ?? "{}",
    ) as { chatDisclosure?: "all" | "none" };
    if (value.chatDisclosure === "all" || value.chatDisclosure === "none")
      submittedDisclosure = value.chatDisclosure;
  } catch {
    // The authenticated runtime remains the source of truth. Malformed
    // evidence is rejected there; this merely avoids inventing display state.
  }
  const ownRole = role ?? (trade.maker_role === "buyer" ? "seller" : "buyer");
  const terminalOutcome=d.outcome&&d.outcome!=="pairing";
  const myFee = BigInt(
    d.dispute || terminalOutcome
      ? "0"
      : actor === trade.maker
        ? trade.maker_fee_sats
        : quote?.taker_fee_sats??"0",
  );
  const deposit = BigInt(
    actor === trade.maker ? trade.maker_bond_sats : quote?.taker_bond_sats??"0",
  );
  const bondRole = actor === trade.maker ? "maker_bond" : "taker_bond";
  const lockedDeposit = BigInt(
    d.locks.find((lock) => lock.role === bondRole)?.value ?? 0,
  );
  const early=d.earlyCancellation,earlyLeg=early?.returns[actor],cancelledByMe=early?.consent.command.actor===actor;
  const sellerDefault=early?.sellerDefault===true,makerTimeout=early?.makerTimeout===true;
  const retryEarly=!sellerDefault&&!actionError?.defaultClosure&&actionError?.earlyAction==="cancel_early"&&canCancelEarly(trade,actor,d)?"cancel_early":
    actionError?.earlyAction==="return_cancelled"&&d.outcome==="early_refund"&&!earlyLeg?"return_cancelled":undefined;
  const earlyReturn=earlyReturnSummary(trade,actor,d);
  const peerCompensation=earlyReturn?.compensation??0n,penaltyFee=earlyReturn?.platformFee??0n;
  const cancelBond=peerCompensation+penaltyFee;
  const paysPenalty=makerTimeout||sellerDefault?actor===trade.maker:cancelledByMe;
  const depositReturn=paysPenalty?lockedDeposit-cancelBond:terminalOutcome?lockedDeposit:deposit-myFee;
  const refundToMe = d.locks
    .filter(
      (lock) =>
        lock.role === bondRole ||
        (lock.role === "principal" && role === "seller"),
    )
    .reduce((sum, lock) => sum + BigInt(lock.value), 0n);
  const needsFunds =
    needsFunding && !busy && !ownFundingPending && state.availableSats !== undefined && lockAmount > BigInt(state.availableSats);
  const estimatedAmount = estimatedTrade(trade);
  const waitingForMatch = trade.state === "listed" && actor === trade.maker && !expiredOffer(trade, now, d);
  const exceptional = !!(terminalOutcome || d.dispute || d.cancellation);
  const fundingLabel = sellerSecureReview?`Lock ${sats(String(lockAmount))} sats`:`Lock ${sats(String(lockAmount))} sats${trade.state==="draft"?" and publish offer":""}`;
  const takeAmount=taking&&quote?contributionTotal(fundingContributions(quote,actor,undefined,true)):undefined;
  const ask=(action:TradeReview["action"])=>{
    if(action==="match"&&(!taking||!quote))return;
    if(action==="match"&&!takeRateUsable(marketRate,at)){refreshMatchPrice();return;}
    feedbackCue("selection");
    setConfirmation(action==="match"&&quote
      ? captureTradeReview(quote,actor,state.sessionActor,{action,choice:{appearance:candidateAppearance,method:selectedMethod}})
      : action!=="match"?captureTradeReview(trade,actor,state.sessionActor,{action}):undefined);
  };
  function withdrawOffer(){
    if(expiredOffer(trade,now,d))void run("withdraw",captureTradeReview(trade,actor,state.sessionActor,{action:"withdraw"}));
    else ask("withdraw");
  }
  const handledClose=useRef<string|undefined>(undefined);
  useEffect(()=>{
    if(!closeReview||handledClose.current===closeReview||!closeReview.startsWith(`${trade.id}:${trade.revision}:`)||actor!==trade.maker||!["listed","paused"].includes(trade.state))return;
    handledClose.current=closeReview;
    if(closeReview.split(":")[2]==="renew")void reviewReturnedOffer();
    else withdrawOffer();
  },[closeReview,actor,trade.id,trade.revision,trade.state]);
  useEffect(()=>{if(!offerAvailable&&confirmation?.action==="match")setConfirmation(undefined);},[offerAvailable,confirmation?.action]);
  const reviewedAmount=confirmation?.amount??0n;
  const reviewedSecure=confirmation?.action==="lock"&&postMatchPairing(confirmation.terms)&&
    confirmation.actor===confirmation.trade.maker&&confirmation.trade.maker_role==="seller"&&!confirmation.terms.makerBondPaired;
  const financialReview=confirmation?.funding?confirmation:undefined;
  const reviewedEarlyReturn=confirmation?.earlyReturn;
  const reviewedRole=confirmation&&roleOf(confirmation.trade,confirmation.actor);
  const reviewedCompensation=reviewedEarlyReturn&&reviewedRole?reviewedEarlyReturn[reviewedRole==="buyer"?"seller":"buyer"]:0n;
  const reviewChanged=confirmation&&!tradeReviewIsCurrent(confirmation,trade,actor,state.sessionActor);
  const priceChanged=confirmation?.action==="match"&&(!takeRateUsable(confirmation.terms.acceptedRate,at??Date.now())||
    confirmation.terms.acceptedRate?.signature!==marketRate?.signature);
  const instructionsReview=confirmation?.action==="match"&&confirmation.terms.contractDescription?confirmation:undefined;
  const instructionsAccepted=!instructionsReview||!reviewChanged&&acceptedReview===instructionsReview;
  const cancellationRequester = d.cancellation?.command.actor === actor;
  const cancellationWaiting = !role
    ? "Cancellation requested. Checking who needs to respond."
    : cancellationRequester
      ? "You asked to cancel. Waiting for the other trader to agree or decline. You can keep using chat."
      : "The other trader asked to cancel. You can agree or decline and keep using chat.";
  const waiting = agreedTimeElapsed
      ? "The agreed payment and confirmation time has passed. You can still report a payment already sent, and the seller can still release after checking receipt. Cancellation or a dispute remain available."
    : trade.state === "draft"
      ? undefined
      : trade.state === "paused"?"Paused · Hidden from the market. Your deposit stays locked."
      : trade.state === "listed"
        ? role
          ? undefined
          : undefined
        : trade.state === "matched"
          ? d.outcome==="pairing"
            ? "Waiting for confirmation of the offer deposit."
            : pendingFunding
            ? fundingWindowClosed?"The funding window ended. Checking the saved attempt before closing the trade.":"Waiting for confirmation of the locked funds."
            : fundingWindowClosed&&d.locks.length<3
              ? "The funding window has ended."
              : actor===trade.maker && role==="seller" && needsFunding && !sellerSecured && !continuingSellerPrincipal
                ? "The taker is waiting for you. Lock your funds to send payment instructions in chat."
              : waitingForMakerPairing ? actor===trade.taker?"Waiting for maker approval":buyerAutoPair?"Securing your offer deposit…":"Your offer was accepted. Secure the trade to continue."
              : continuingSellerPrincipal ? "The trade amount is approved."
              : needsFunding
              ? "Your offer was accepted. Lock your share of the funds to continue."
              : sellerSecured && chatReady
                ? undefined
                : fundingWaiting(trade, d.locks,!!d.makerBondPaired)
          : trade.state === "funded" && !chatReady
            ? "Checking the locked funds before opening chat."
            : trade.state === "funded"
              ? undefined
              : trade.state === "payment_sent"
                ? role === "seller"
                  ? `The buyer reported paying ${fiat(trade.fiat_minor,trade.fiat_currency)} ${trade.fiat_currency}. Check that you received it before releasing Bitcoin.`
                  : "Waiting for seller confirmation and Bitcoin release"
                : trade.state === "withdrawing"
                  ? `Returning your ${sats(trade.maker_bond_sats)}-sat deposit. Keep this saved offer open.`
                  : trade.state === "withdrawn"
                    ? "Your full deposit has returned to your wallet."
                    : trade.state === "cancelling"
                      ? cancellationRequester ? cancellationWaiting : undefined
                      : trade.state === "refunding"
                        ? makerTimeout?"Processing the taker’s refund and the maker’s bond claim.":sellerDefault?"Waiting for confirmation of the funding closure.":early?earlyLeg?.observed?cancelledByMe?"Your cancellation payment is confirmed.":"Your funds have returned.":earlyLeg?"Completing your saved payment.":"The trade was cancelled. Collect your locked funds below.":role==="seller"?"Completing the agreed return of funds.":"Waiting for the seller to complete the agreed return of funds."
                        : trade.state === "refunded"
                          ? sellerDefault?"The funding closure is confirmed.":early?"The cancellation payments are confirmed.":"Locked funds have returned. No fee or penalty was charged."
                          : trade.state === "disputed"
                            ? d.ruling
                              ? `Review the platform's ruling. ${d.executor?`The ${d.executor}`:d.approvers==="either"?"Either trader":`The ${d.approvers}`} can approve the payment.`
                              : evidenceSubmitted
                                ? undefined
                                : undefined
                            : trade.state === "adjudicating"
                              ? d.bitcoin?"The unilateral exit is approved. Arket will check for confirmation.":role===d.executor?"Completing the approved dispute payment.":`Waiting for the ${d.executor} to complete the approved payment.`
                              : trade.state === "resolved"
                                ? "The dispute payment is complete."
                                : trade.state === "releasing"
                                  ? role==="seller"?"Release authorized. Sending Bitcoin…":"Waiting for confirmation of your Bitcoin payment."
                                  : "Your trade is complete.";
  const waitingOnMaker=waitingForMakerPairing&&actor===trade.taker&&!fundingWindowClosed;
  const reconcilePairing=trade.state==="matched"&&actor===trade.taker&&d.outcome==="pairing"&&!!d.released;
  const actionStatus = waitingOnMaker?"Waiting for maker approval":
    continuingSellerPrincipal && !fundingWindowClosed && !pendingFunding ? waiting :
    busy ? trade.state==="draft"&&progress?.funding&&progress.pending ? "Preparing your deposit…" : progress?.pending ? progress.stage : working : waiting;
  const milestone=waitingOnMaker?"Offer accepted"
    : actionStatus==="Confirming the match…"?"Funds locked"
    : actionStatus==="Publishing the offer…"?"Offer deposit locked"
    : trade.state==="payment_sent"?"Payment reported"
    : trade.state==="releasing"?"Release approved"
    : trade.state==="cancelling"?"Cancellation requested"
    : trade.state==="refunding"&&!early?"Return agreed"
    : trade.state==="adjudicating"?"Ruling approved"
    : undefined;
  // A single user-facing step spans pairing, payout authorization and chat
  // verification. Gaps between their worker requests are part of that step.
  const verifyingSecurity = securing && (
    trade.state === "funded" ||
    sellerSecured ||
    actor === trade.maker && (!waitingForMakerPairing||buyerAutoPair) && !fundingWindowClosed && !d.makerBondPaired && !pendingFunding && d.locks.some(lock => lock.role === "taker_bond") ||
    role === "buyer" && !!d.makerBondPaired && d.locks.length === 3
  );
  const advancingContribution = !!working || !!(progress?.pending && progress.funding);
  const openingWallet=!state.connected&&state.preparation?.phase==="connecting";
  const verificationIssue = verifyingSecurity && (
    (trade.state === "funded" || sellerSecured) && chatError ||
    (failure ? "Securing this trade is paused." : !state.connected&&!openingWallet ? "Reconnect your wallet to continue securing this trade." : "")
  );
  const securityStatus = advancingContribution ? actionStatus
    : verificationIssue || (verifyingSecurity ? openingWallet?"Opening wallet and loading conversation…":"Securing trade funds…" : waiting);
  const renewalPolicy=escrowRenewalPolicy(trade,d,actor);
  const quietRenewalDue=renewalPolicy.quiet&&!!d.escrowExpiresAt&&d.escrowExpiresAt*1000<=Date.now()+48*3600000;
  const checkedRenewal=useRef("");
  useEffect(()=>{
    if(visible===false){checkedRenewal.current="";return;}
    if(at!==undefined||readOnly||busy||renewalFeedback?.trade===trade.id||!role||!state.connected||!quietRenewalDue&&!renewalPolicy.prompt)return;
    const scope=JSON.stringify([state.sessionActor,trade.id,trade.revision]);
    if(checkedRenewal.current===scope)return;
    checkedRenewal.current=scope;
    void paidRenewal();
  },[visible,at,readOnly,busy,quietRenewalDue,renewalFeedback,role,actor,state.connected,state.sessionActor,trade.id,trade.revision,trade.state]);
  const headerWaiting = !closed && !busy && !failure && !!role && !agreedTimeElapsed && (
    trade.state === "payment_sent" && role === "buyer" ||
    trade.state === "cancelling" && cancellationRequester ||
    ["releasing", "withdrawing", "refunding", "adjudicating"].includes(trade.state)
  ) ? waiting : undefined;
  const showActionStatus=!securing&&!closed&&(!d.dispute||busy)&&
    (busy||Boolean(waiting&&!headerWaiting));
  const sentAmount=(trade.state==="matched"||trade.state==="funded")&&role==="buyer"
    ? minorText(trade.fiat_minor,trade.fiat_currency).replace(/(\.\d*?[1-9])0+$|\.0+$/,"$1")
    : undefined;
  const depositTerms = (
    <>
      <dl className="value-list">
        <div>
          <dt>
            <span className="help-label">{terminalOutcome ? "Your locked deposit" : "Your deposit"}<HelpTip label="trade deposit">Your deposit is 5%. When the trade completes, you get your deposit back minus your platform fee.</HelpTip></span>
          </dt>
          <dd>{taking&&!quote?"—":`${sats(String(terminalOutcome ? lockedDeposit : deposit))} sats`}</dd>
        </div>
        {rangeOffer&&role&&trade.taker&&!terminalOutcome&&<div><dt>Maker deposit at risk</dt><dd>{sats(String(makerPenalty(trade)))} sats</dd></div>}
        <div>
          <dt>{d.dispute?"Platform dispute fee from the pool":rangeOffer&&["draft","listed","paused"].includes(trade.state)&&role?"Platform fee at the maximum amount":"Platform fee"}</dt>
          <dd>{taking&&!quote?"—":d.dispute?(awarded?`${awarded.arbiter.toLocaleString()} sats`:"Set by the ruling"):`${["draft","listed","paused"].includes(trade.state)?"≈ ":""}${sats(String(myFee))} sats`}</dd>
        </div>
        {(d.dispute||terminalOutcome)&&<div>
          <dt>
            {d.dispute ? "You receive" : "Deposit returned"}
          </dt>
          <dd>{d.dispute?(awarded&&role?`${awarded[role].toLocaleString()} sats`:"Not decided"):`${["draft","listed","paused"].includes(trade.state)?"≈ ":""}${sats(String(depositReturn))} sats`}</dd>
        </div>}
      </dl>
      {terminalOutcome && <p className="caption">
        {d.dispute?"The ruling divides the trade amount and both deposits. It may include a platform dispute fee. There is no separate trade fee.":early?"The cancelling trader's deposit is split between the other trader and the platform. Sale principal and the other trader's deposit are returned. No trading fee applies.":"Cancellation returns only locked funds. No trade fee or penalty applies."}
      </p>}
    </>
  );

  const conversation = !closed && !!role && (trade.state==="matched" || canChat);
  const takerChatVisible=visible&&conversation&&actor===trade.taker;
  useLayoutEffect(()=>{
    if(takerChatVisible)diagnosticStage("trade.takerChatRendered",performance.now());
  },[takerChatVisible,trade.id]);
  useLayoutEffect(()=>{
    const sample=journey.current;
    const record=(name:string,start:number)=>{
      diagnosticStage("trade."+name,start);
      if(actionArea.current)actionArea.current.dataset[name+"Ms"]=String(Math.round(performance.now()-start));
    };
    if(sample.id!==trade.id)return;
    if(sample.take!==undefined&&actor===trade.taker&&d.takerConsent){
      record("acceptToMatch",sample.take);
      delete sample.take;sample.matched=performance.now();
    }
    if(sample.matched!==undefined&&chatReady&&canChat){
      record("matchToChat",sample.matched);delete sample.matched;
    }
    if(sample.release!==undefined&&trade.state==="completed"){
      record("releaseToReceipt",sample.release);delete sample.release;
    }
  },[trade,actor,chatReady,canChat]);
  const awaitingPrincipal=trade.state==="matched"&&!d.locks.some(lock=>lock.role==="principal");
  const chatReadOnly = agreedTimePassed(trade, now, d);
  const showAmounts = !conversation && !d.dispute && !closed;
  const makerInstructions = d.contractDescription && (
    <section className="contract-description trade-room-instructions" aria-label="Maker’s instructions">
      <h3>Maker’s instructions</h3>
      <p className="contract-description-text">{d.contractDescription}</p>
    </section>
  );
  const amounts = (
    <section className={`trade-terms ${chatReady || d.dispute ? "is-compact" : ""}`} aria-label="Trade amounts and platform fees">
      <div className="trade-principal">
        <div>
          <span>
            {terminalOutcome
              ? "Trade amount"
              : ownRole === "buyer"
                ? "You buy"
                : "You sell"}
          </span>
          <strong>
            {taking&&!quote?"—":`${estimatedAmount?"≈ ":""}${sats(taking?quote!.principal_sats:trade.principal_sats)}`}
            <small> sats</small>
          </strong>
          {estimatedAmount && <span className="trade-estimate-note">Fixed when someone accepts.</span>}
        </div>
        <div>
          <span>
            {terminalOutcome
              ? "Agreed payment"
              : ownRole === "buyer"
                ? "You pay"
                : "You receive"}
          </span>
          <strong>
            {taking?selectedFiat?fiat(selectedFiat,trade.fiat_currency):"—":fiat(trade.fiat_minor,trade.fiat_currency)}
            <small> {trade.fiat_currency}</small>
          </strong>
        </div>
      </div>
      <PaymentTerms methods={!d.taker?d.paymentMethods:undefined} method={d.taker?d.paymentMethod:selectedMethod} premiumBps={d.premiumBps}/>
      {!securing && !closed && !["draft", "listed", "paused", "matched"].includes(trade.state) ? (
        <Disclosure title="Deposits and platform fees">{depositTerms}</Disclosure>
      ) : (
        depositTerms
      )}
      {showAmounts && makerInstructions}
    </section>
  );
  const canOpenDispute = !!role && !closed && ["matched","funded","payment_sent","cancelling"].includes(trade.state) && d.makerBondPaired && d.locks.length===3 && !d.outcome;
  const disputeUnlocked=disputeWindowOpen(d,now);
  const disputeAction = canOpenDispute && (
    <Button variant="quiet" disabled={busy || pendingFunding || !state.connected || !disputeUnlocked} onClick={() => ask("dispute")}>
      {disputeUnlocked?"Open dispute":d.fundingDeadline?`Dispute available at ${new Date(d.fundingDeadline*1000).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}`:"Dispute unavailable"}
    </Button>
  );
  function reviewFundingClosure(){
    if(!closurePlan||!role)return;
    feedbackCue("selection");
    setDefaultReview({
      consent:captureTradeReview(trade,actor,state.sessionActor,{action:"cancel_early"},closurePlan),
      makerTimeout:!!closurePlan.details.makerTimeout,
    });
  }
  const reviewMakerTimeout=defaultReview?.makerTimeout;
  const split=reviewMakerTimeout?makerTimeoutSplit(defaultReview.consent.trade):undefined;
  const reviewedTerms=defaultReview?.consent.terms;
  const unlockAt=reviewMakerTimeout&&reviewedTerms?.latestMatchAt&&reviewedTerms.directFunding
    ?reviewedTerms.latestMatchAt+reviewedTerms.directFunding.fundingWindow:undefined;
  const helpActions = role && trade.state==="matched" ? (
    <div className="trade-action-help">
      {makerTimeoutAvailable
        ?<Button variant="quiet" disabled={busy||!state.connected} onClick={reviewFundingClosure}>Recover locked funds</Button>
        :!!closurePlan?.details.sellerDefault
        ?<Button variant="quiet" disabled={busy||!state.connected} onClick={reviewFundingClosure}>Review funding closure</Button>
        :<Button variant="quiet" disabled={busy||!state.connected||!canCancelEarly(trade,actor,d)} onClick={()=>ask("cancel_early")}>Cancel trade</Button>}
      {disputeAction}
      {!makerTimeoutAvailable&&<HelpTip label="early cancellation">Before payment is ready, you can cancel once your deposit is confirmed. The confirmation shows your penalty. Half goes to the other trader and half to the platform. Any sale amount you locked is returned. A pending deposit or move must finish first.</HelpTip>}
    </div>
  ) : role && ["funded","payment_sent","cancelling"].includes(trade.state) &&
    (trade.state !== "cancelling" || d.locks.length === 3) && (
    <Disclosure title={agreedTimeElapsed ? "Resolve this trade" : "More trade options"}>
      <div className="trade-help" role="group" aria-label="Trade resolution options">
        {trade.state !== "cancelling" && (
          <Button variant="quiet" disabled={busy || pendingFunding || !state.connected} onClick={() => ask("cancel")}>
            Ask to cancel
          </Button>
        )}
        {disputeAction}
      </div>
    </Disclosure>
  );
  const chat = conversation && (
        <section key="chat" className="trade-chat-area" aria-label="Chat">
          <header>
            <div>
              <div className="help-label"><h3>Chat</h3><HelpTip label="trade chat">Only you and the other trader can read these messages. In a dispute, you can share the full saved chat with the platform or share no chat.</HelpTip></div>
            </div>
            <MessageSquare aria-hidden="true" size={18} />
          </header>
          <div
            ref={messageList}
            className={`chat-transcript ${messages.length ? "" : "is-empty"}`}
            role="log"
            aria-label="Trade messages"
            tabIndex={0}
            aria-relevant="additions text"
            onScroll={(event) => {
              const list = event.currentTarget;
              atBottom.current =
                list.scrollHeight - list.clientHeight - list.scrollTop < 32;
            }}
          >
            {awaitingPrincipal && role==="buyer" && <p role="status">The seller still has to fund the escrow. Do not send any payment yet. You can write in chat in the meantime.</p>}
            {!chatReady&&!history.loaded&&!chatError&&<p className="caption" role="status">Loading conversation…</p>}
            {!messages.length && chatReady && trade.state!=="matched" && <p className="caption">{!canChat?"No messages were exchanged.":role === "buyer" ? "Agree with seller on where to send the payment" : "Agree with buyer on where to send the payment"}</p>}
            {(chatReady||history.loaded) && messages.map((message) => (
              <div
                className={`chat-message ${message.actor === actor ? "is-own" : ""}`}
                key={message.id}
              >
                <div className="chat-message-author">
                  <Persona
                    publicKey={message.actor}
                    appearance={
                      message.actor === d.maker.actor
                        ? d.maker.appearance
                        : d.taker?.appearance
                    }
                    name={false}
                  />
                  <small>
                    {message.actor === actor ? "You" : "Partner"}
                    {message.pending ? " · sending" : ""}
                  </small>
                </div>
                <p>{message.text}</p>
              </div>
            ))}
          </div>
          {chatError && <Notice tone="danger">{chatError}</Notice>}
          {!canChat ? null : chatReadOnly ? <p className="caption" role="status">Chat is read-only. You can still report or confirm payment, or get help.</p> : <form
              className="chat-compose"
              onSubmit={(event) => {
                event.preventDefault();
                if (canChat && chatReady) void send();
              }}
            >
              {draft.error&&<Notice tone="danger">{draft.error}</Notice>}
              {draft.refused?.map(message=><div key={message.id} className="chat-message is-own">
                <p>{message.text}</p>
                <Button variant="quiet" disabled={!!draft.text} onClick={()=>updateDraft(old=>({...old,text:message.text,refused:old.refused?.filter(row=>row.id!==message.id)}))}>Edit unsent message</Button>
              </div>)}
              <Field label="Message">
                <textarea
                  rows={2}
                  disabled={!chatReady}
                  value={draft.text}
                  maxLength={2000}
                  onChange={event=>{const text=event.target.value;updateDraft(old=>({...old,text}));}}
                />
              </Field>
              <Button
                type="submit"
                disabled={!chatReady || draft.saving || !draft.text.trim()}
              >
                Send
              </Button>
            </form>}

        </section>
      );
  if(readOnly)return <Notice tone="caution">This saved trade is read-only. Its signed records and input reservations are retained.</Notice>;
  if(actor===trade.maker && (makerTimeout || sellerDefault || fundingWindowClosed && trade.taker && fundingClosurePlan(trade,trade.taker,now,d))){
    const settled=early?.penalty?.observed || trade.state==="refunded";
    return <section className="trade-actions"><div className="receipt">
      <h3>The funding window ended</h3>
      <p>You missed the deadline to secure the trade.</p>
      <dl className="value-list"><div><dt>{settled?"Deposit forfeited":"Deposit subject to penalty"}</dt><dd>{sats(String(makerPenalty(trade)))} sats</dd></div></dl>
      <Button variant="quiet" onClick={onWallet}>Open wallet</Button>
    </div></section>;
  }
  if(d.rollover)return <section role="status"><h2>Renewing offer…</h2></section>;
  return (
    <>
      {!!role && !closed && !!d.followUpAt && now>=d.followUpAt*1000 && <Notice tone="caution">If payment is still unresolved, use the trade options to get help.</Notice>}
      <header className={`trade-introduction ${conversation ? "is-conversation" : ""}`}>
        {!conversation && !exceptional && !expiredOffer(trade,now,d) && (!closed || trade.state==="completed") && (
          <ol className="progress-rail" aria-label="Trade progress">
            {["Offer", "Public", "Match", "Pay", "Finish"].map((label, i) => (
              <li
                key={label}
                className={
                  i < stage ? "is-done" : i === stage ? "is-current" : ""
                }
                aria-current={i === stage ? "step" : undefined}
              >
                <span aria-label={i < stage ? "Complete" : undefined}>
                  {i < stage ? <Check aria-hidden="true" size={12} /> : i + 1}
                </span>
                {label}
              </li>
            ))}
          </ol>
        )}
        <div className={`trade-personas ${waitingForMatch ? "is-waiting" : !shownPeer ? "is-single" : ""}`} role="group" aria-label="You and your trading partner">
          <div className="trade-persona is-own">
            <span>{role?`You · ${role}`:"You · reviewing offer"}</span>
            <Persona
              key={`${actor ?? "candidate"}:${role ? "locked" : candidateAppearance}`}
              publicKey={actor || trade.maker}
              appearance={role ? ownPerson?.appearance : candidateAppearance}
              mood={closed || trade.state==="listed" && !!role ? "serene" : myTurn ? "attentive" : "curious"}
              tint
            />
          </div>
          {shownPeer ? (
            <div className="trade-persona">
              <span>
                {role === "buyer" || (!role && trade.maker_role === "seller") ? "Seller" : "Buyer"}
              </span>
              <Persona
                publicKey={shownPeer.actor}
                appearance={shownPeer.appearance}
                mood={closed ? "serene" : myTurn ? "curious" : "attentive"}
                tint
              />
            </div>
          ) : waitingForMatch && (
            <p className="trade-taker-waiting" role="status">Waiting for a taker</p>
          )}
        </div>
        {headerWaiting && <p className="trade-presence trade-status-line" role="status">
          {statusText(headerWaiting)}
        </p>}
        {securing && (trade.state!=="matched" || awaitingPrincipal || !!verificationIssue) && <TradeProgress id="trade-next-action" className="trade-security-status"
          message={waitingOnMaker?actionStatus:securityStatus} milestone={milestone} label="Securing trade funds"
          working={!waitingOnMaker&&(advancingContribution || verifyingSecurity && !verificationIssue)}/>}
        <div className="trade-window"><DeadlineChip state={trade.state} terms={d} now={now}/></div>
      </header>
      {conversation && chat}
      {!conversation && !d.dispute && !closed && amounts}
      {!showAmounts && makerInstructions}
      <section
        ref={actionArea}
        className={`trade-actions ${canChat && chatReady ? "is-conversation" : ""} ${d.dispute && !busy && !failure ? "is-passive" : ""}`}
        data-trade-state={trade.state}
        data-trade-id={trade.id}
        data-feedback-ms={feedbackMs}
        data-locked-outputs={d.locks.length}
        aria-label="Next trade action"
      >
        {showActionStatus && <TradeProgress id="trade-next-action" message={actionStatus}
          milestone={busy?milestone:undefined} working={busy&&!waitingOnMaker}/>}
        {inactiveDraft(trade,now)&&<p role="status">This draft has expired. Create a new offer.</p>}
        {!role&&(!available||trade.state==="listed"&&!fundingTermsAvailable)&&<p role="status">This offer is no longer available. Return to the market to choose another.</p>}
        {taking && (
          <>
          <MethodChoices methods={d.paymentMethods} selected={selectedMethod} onSelect={setSelectedMethod} disabled={busy}
            timing={id=>formatWindow(d.paymentOptions?.find(o=>o.method===id)?.seconds??d.window??0)}/>
          {rangeOffer&&<Field label={`Trade amount (${trade.fiat_currency})`} help="The person who accepts this offer chooses one amount within this range." hint={`Choose ${fiat(liveRange?.minimum??d.minimumFiat,trade.fiat_currency)}–${fiat(liveRange?.maximum??trade.maximum_fiat_minor!,trade.fiat_currency)} ${trade.fiat_currency}.`}><input inputMode="decimal" value={enteredAmount} onChange={event=>setSelectedAmount(event.target.value)} disabled={busy} /></Field>}
          <div className="offer-rate"><div>{rateLoading?<span role="status">Getting the current rate…</span>:rateError?<span>{rateError}</span>:marketRate?<><strong>1 BTC = {Number(adjustedRate(marketRate,d.premiumBps)).toLocaleString("en-US",{maximumFractionDigits:8})} {trade.fiat_currency}</strong><small>{premiumLabel(d.premiumBps)} · rate set when you accept</small></>:null}</div><Button variant="quiet" disabled={rateLoading||busy} onClick={()=>setRateTick(n=>n+1)}>{rateError?"Try rate again":"Update rate"}</Button></div>
          {taking&&rangeOffer&&quote&&<p className="caption">Maker deposit at risk: {sats(String(makerPenalty(quote)))} sats</p>}
          {selectionError&&!rateLoading&&<Notice tone="caution">{selectionError}</Notice>}
          <Button
            variant="primary"
            disabled={busy || rateLoading || !!rateError || !actor || !selectedMethod || !!selectionError}
            onClick={() => ask("match")}
          >
            {takeAmount===undefined?"Accept offer":`Lock ${sats(String(takeAmount))} sats and accept offer`}
          </Button>
          </>
        )}
        {["listed","paused"].includes(trade.state)&&actor===trade.maker && (
          <div className="trade-offer-controls">
          {trade.state==="paused" && !d.publicUntil && <p role="status">Offer wasn't published. Your deposit is still locked because its lifetime could not cover the offer. Close the offer to return your deposit.</p>}
          <OfferAvailabilityControls trade={trade} availability={availability} at={now}/>
          <div className="trade-action-help">
            <Button
              disabled={busy||availability.state(trade.id)?.pending||availability.state(trade.id)?.unknown}
              onClick={withdrawOffer}
            >
              {expiredOffer(trade,now,d)?"Withdraw now":"Close offer"}
            </Button>
            {expiredOffer(trade,now,d)&&<Button disabled={busy} onClick={()=>void reviewReturnedOffer()}>Renew offer</Button>}
            <HelpTip label="closing your offer">You can close this unmatched offer and return your full {sats(trade.maker_bond_sats)}-sat deposit. No fee or penalty.</HelpTip>
          </div>
          </div>
        )}
        {needsFunds && publishIssue?.kind!=="balance" && (
          <Notice tone="caution" title="Add funds to continue">
            <p>{trade.state==="draft"?`You need ${sats(String(lockAmount-BigInt(state.availableSats!)))} more sats for this deposit.`:`This step needs ${sats(String(lockAmount))} sats. Your wallet does not have enough balance.`}</p>
            <Button variant="primary" onClick={onWallet}>Open wallet to fund</Button>
          </Notice>
        )}
        {needsFunding && !state.connected &&
          <TradeProgress message="Checking your available funds…" label="Checking available funds" working={!busy}/>}
        {needsFunding && !continuingSellerPrincipal && !fundingWindowClosed && !inactiveDraft(trade,now) && !publishIssue && (
          <Button
            variant="primary"
            disabled={busy || checking || verifyingSecurity || ownFundingPending || !state.connected || needsFunds}
            onClick={() =>
              ask(trade.state === "draft" ? "publish" : "lock")
            }
          >
            {fundingLabel}
          </Button>
        )}
        {(trade.state === "matched" || trade.state === "funded") && role === "buyer" && (
          <Button
            variant="primary"
            disabled={trade.state !== "funded" || busy || !state.connected}
            onClick={() => ask("paid")}
          >
            I've sent {sentAmount} {trade.fiat_currency}
          </Button>
        )}
        {quietRenewalDue&&role&&renewalFeeReview?.trade===trade.id&&renewalFeeReview.session===state.sessionActor&&renewalFeeReview.revision===trade.revision&&
          <Button disabled={busy||!state.connected} onClick={()=>setShowRenewalReview(true)}>Review escrow renewal fee</Button>}
        {!d.dispute&&renewalFeedback?.trade===trade.id&&<Notice tone="caution" role="status">{renewalFeedback.message} <Button disabled={busy} onClick={()=>void paidRenewal()}>Retry renewal</Button></Notice>}
        {role==="buyer"&&d.readinessProof&&!d.payout&&["funded","payment_sent"].includes(trade.state)&&<Button disabled={busy||!state.connected} onClick={()=>void run("sync")}>Approve payout from renewed escrow</Button>}
        {trade.state==="payment_sent"&&role==="seller"&&d.readinessProof&&!d.payout&&<p>The buyer can approve the payout from the renewed escrow. If they are unavailable, open a dispute to request settlement.</p>}
        {trade.state === "payment_sent" && role === "seller" && (!d.readinessProof||d.payout) && (
          <Button
            variant="primary"
            disabled={busy || !state.connected}

            onClick={() => ask("release")}
          >
            Release Bitcoin
          </Button>
        )}
        {trade.state === "cancelling" && role && (cancellationRequester ? (
          <Button disabled={busy} onClick={() => void run("retract")}>Withdraw my request</Button>
        ) : (
          <>
            <Button disabled={busy} onClick={() => setDismissedCancellation(undefined)}>Review cancellation request</Button>
            <Dialog open={visible && !confirmation && dismissedCancellation!==d.cancellation?.command.command_id}
              title="The other trader asked to cancel"
              onClose={() => setDismissedCancellation(d.cancellation?.command.command_id)}>
              <p>Agree only if no payment is owed. Each trader gets their locked funds back without a fee or penalty.</p>
              <div className="form-stack">
                <Button variant="primary" disabled={busy} onClick={() => ask("refund")}>Agree to cancel and return funds</Button>
                <Button disabled={busy} onClick={() => void run("decline")}>Decline and continue trade</Button>
              </div>
            </Dialog>
          </>
        ))}
        {trade.state === "completed" && (
          <div className="receipt" role="status">
            <Check aria-hidden="true" />
            <h3>{statusText(role==="buyer"?"Bitcoin received.":"Trade complete.")}</h3>
            <p>
              {role === "buyer"
                ? "Your Bitcoin is ready to spend."
                : "The buyer received the Bitcoin. Your deposit was returned minus your fee."}
            </p>
            <dl className="value-list">
              <div>
                <dt>Bitcoin {role === "buyer" ? "received" : "released"}</dt>
                <dd>{sats(trade.principal_sats)} sats</dd>
              </div>
              <div>
                <dt>Deposit returned after fee</dt>
                <dd>{sats(String(deposit - myFee))} sats</dd>
              </div>
              <div>
                <dt>Platform fee</dt>
                <dd>{["draft","listed","paused"].includes(trade.state)?"≈ ":""}{sats(String(myFee))} sats</dd>
              </div>
            </dl>
            <Button variant="primary" onClick={onWallet}>Open wallet</Button>
          </div>
        )}
        {trade.state === "withdrawn" && (
          <div className="receipt" role="status">
            <Check aria-hidden="true" />
            <h3>{statusText("Offer withdrawn.")}</h3>
            {actor===trade.maker&&d.publicUntil&&now>=d.publicUntil*1000&&<Button disabled={busy} onClick={()=>void reviewReturnedOffer()}>Renew offer</Button>}
            {renewOfferQuote&&<Dialog open title="Renew offer" onClose={()=>setRenewOfferQuote(undefined)}>
              <dl className="value-list"><div><dt>Deposit from your wallet</dt><dd>{sats(String(renewOfferQuote.amount))} sats</dd></div><div><dt>Listing duration</dt><dd>{formatWindow(d.publicDuration)}</dd></div></dl>
              <Button disabled={busy} onClick={()=>void renewReturnedOffer()}>Lock {sats(String(renewOfferQuote.amount))} sats and renew</Button>
            </Dialog>}
            <p>Your full deposit is available in your wallet.</p>
            <dl className="value-list">
              <div><dt>Deposit returned</dt><dd>{sats(trade.maker_bond_sats)} sats</dd></div>
              <div><dt>Fee</dt><dd>0 sats</dd></div>
            </dl>
            <Button variant="primary" onClick={onWallet}>Open wallet</Button>
          </div>
        )}
        {d.outcome==="early_refund"&&trade.state==="refunding"&&role&&<div className="receipt">
          <h3>{sellerDefault?"Funding closure pending":"Trade cancelled before payment was ready."}</h3>
          {sellerDefault?<p>The buyer’s return and the split of the seller’s deposit are awaiting confirmation.</p>:<>
            <p>{makerTimeout?"The taker’s full contribution returns independently. Once the maker’s bond unlocks, the taker and platform share the penalty. Any unused deposit returns to the maker.":cancelledByMe?`Your ${sats(String(cancelBond))}-sat deposit pays ${sats(String(peerCompensation))} sats to the other trader and ${sats(String(penaltyFee))} sats to the platform.`:earlyReturn?.openingObserved?`The other trader cancelled. Your ${sats(String(peerCompensation))}-sat compensation is confirmed.`:`The other trader cancelled. Your compensation is ${sats(String(peerCompensation))} sats, once their cancellation payment completes.`}</p>
            {earlyLeg?.observed?<p className="trade-status-line" role="status">{verifiedMilestone(cancelledByMe?"Your cancellation payment is confirmed.":"Your funds have returned.")}{!makerTimeout&&statusText("The other trader can collect their own funds independently.")}</p>:!earlyLeg&&earlyReturn&&earlyReturn.ownReturn>0n?<Button variant="primary" disabled={busy||!state.connected} onClick={()=>ask("return_cancelled")}>Return my {sats(String(earlyReturn.ownReturn))} sats</Button>:!earlyLeg&&!makerTimeout?<p>You have no locked contribution to return.</p>:null}
          </>}
          <Button variant="quiet" onClick={onWallet}>Open wallet</Button>
        </div>}
        {trade.state === "refunded" && (
          <div className="receipt" role="status">
            <Check aria-hidden="true" />
            <h3>{statusText(sellerDefault?"Funding closed":"Trade cancelled.")}</h3>
            <p>{makerTimeout?"The taker’s return and the maker’s bond split are confirmed.":sellerDefault?"The buyer’s deposit return and the split of the seller’s deposit are confirmed.":early&&!makerTimeout?"Both returns are confirmed. Only the cancelling trader paid a penalty.":"Each trader received their locked funds back."}</p>
            <dl className="value-list">
              <div>
                <dt>Returned to you</dt>
                <dd>{sats(String(earlyReturn?.observedAmount??refundToMe))} sats</dd>
              </div>
            </dl>
            {early&&!sellerDefault&&!makerTimeout&&<p>{cancelledByMe?`Deposit paid as penalty: ${sats(String(cancelBond))} sats.`:`Compensation received: ${sats(String(peerCompensation))} sats.`}</p>}
            <Button variant="primary" onClick={onWallet}>Open wallet</Button>
          </div>
        )}
        {trade.state === "resolved" && (
          <div className="receipt" role="status">
            <Check aria-hidden="true" />
            <h3>{statusText(d.bitcoin?.observed?"Unilateral exit complete.":"Dispute settled.")}</h3>
            <p>
              {awarded?`Buyer received ${awarded.buyer.toLocaleString()} sats; seller received ${awarded.seller.toLocaleString()} sats; platform dispute fee ${awarded.arbiter.toLocaleString()} sats.`:"The agreed dispute payment is complete."}
            </p>
            {d.bitcoin?.observed && (
              <>
                <p>
                  The network confirmed the awards and fees for this unilateral exit.
                </p>
                {role&&awarded&&awarded[role]>0n&&ownBitcoinAddress&&<div>
                  <p>Your {sats(String(awarded[role]))} sats are in your onchain wallet. No collection step is needed.</p>
                  <code>{ownBitcoinAddress}</code>
                  <Disclosure title="How to access these funds"><p>Open the onchain wallet for your Arket recovery phrase. Use single-signature Taproot (BIP86), account 0, on this network. Verify that the first receiving address matches the one above.</p></Disclosure>
                </div>}
                <dl className="value-list"><div><dt>Payout network fee</dt><dd>{d.bitcoin.feeSats.toLocaleString()} sats</dd></div><div><dt>Escrow unrolling network fees</dt><dd>{(d.bitcoin.ancestors?.feeSats??0).toLocaleString()} sats</dd></div><div><dt>Total network fees</dt><dd>{(d.bitcoin.feeSats+(d.bitcoin.ancestors?.feeSats??0)).toLocaleString()} sats</dd></div></dl>
                <Disclosure title="Recorded confirmations">
                  {d.bitcoin.observed.map((point) => (
                    <div key={point.txid}>
                      <a href={CHAIN.bitcoinURL.replace(/\/api$/,"")+"/tx/"+point.txid} target="_blank" rel="noreferrer">{point.txid}</a>
                      <p>Block {point.height}</p>
                      <code>{point.blockHash}</code>
                    </div>
                  ))}
                </Disclosure>
              </>
            )}
            <Button variant="primary" onClick={onWallet}>Open wallet</Button>
          </div>
        )}
        {!closed && failure && (
          <div ref={publishIssue||publishWaiting?publishFeedback:undefined} tabIndex={publishIssue||publishWaiting?-1:undefined}>
          <Notice
            tone={actionError && !checking && !publishIssue ? "danger" : "caution"}
            role={actionError && !checking ? "alert" : "status"}
          >
            <p>{suggestion
              ? suggestion.paymentOptions ? `Your deposit can cover ${suggestion.paymentOptions.map(o=>`${paymentMethod(o.method)?.name} for ${formatWindow(o.seconds)}`).join(", ")} with a ${offerDuration(suggestion.publicDuration,true)} listing.` : `List for ${offerDuration(suggestion.publicDuration)} instead? You can keep the full chat time.`
              : publishWaiting&&!(failure instanceof WalletPaymentPending)?"Waiting for wallet confirmation…":actionError||checking||reconcilePairing ? failure.message : workerFailure??"Arket couldn’t check this trade’s progress."}</p>
            {publishIssue?.kind==="timing"? editTiming&&<>
              {suggestion&&<Button variant="primary" disabled={busy} onClick={()=>onEditOfferTiming(trade,suggestion)}>
                {suggestion.paymentOptions?"Review shorter chat":`Review ${offerDuration(suggestion.publicDuration,true)} listing`}
              </Button>}
              <Button disabled={busy} onClick={()=>onEditOfferTiming(trade)}>Edit timing</Button>
              {!suggestion&&<Button onClick={onWallet}>Open wallet</Button>}
            </>:publishIssue?.kind==="balance"?<>
              <Button onClick={onWallet}>Open wallet</Button>
              {!needsFunds&&<Button disabled={busy||!state.connected} onClick={()=>ask("publish")}>Try again</Button>}
            </>:
            publishIssue?.kind==="wallet"?<Button disabled={busy||!state.connected} onClick={()=>ask("publish")}>Try again</Button>:
            fundingBlocked ? <>
              <Button onClick={onWallet}>{fundingBlocked==="wallet-payment"?"Check wallet payment":"Open wallet"}</Button>
              <Button disabled={busy||!state.connected} onClick={()=>void run("sync")}>{fundingBlocked==="funds"?"Check funds again":"Check progress"}</Button>
            </> : failure instanceof WalletPaymentPending ? <Button onClick={onWallet}>Check wallet payment</Button> : (actionError||checking||approvedFunding||reconcilePairing) && !needsRulingConsent && (
              <Button
                disabled={busy}
                onClick={() => retryEarly?ask(retryEarly):retryAcceptance?ask("match"):
                  retryFunding?ask(retryFunding):void run("sync")
                }
              >
                {retryEarly?retryEarly==="cancel_early"?"Review cancellation again":"Review return again":continueTake?"Check acceptance":retryAcceptance ? "Try accepting again"
                  : retryFunding==="publish" ? "Review publishing again" : retryFunding ? "Review funding again" : "Check progress"}
              </Button>
            )}
          </Notice>
          </div>
        )}
        {!failure&&(trade.state==="withdrawing"&&actor===trade.maker&&!d.released&&!d.expiryReturn||earlyLeg?.batch&&!earlyLeg.observed||reconcilePairing)&&(
          <Button disabled={busy||!state.connected} onClick={()=>void run("sync")}>Check progress</Button>
        )}
        {helpActions}
      </section>
      {["disputed", "adjudicating"].includes(trade.state) && role && (
        <section className="dispute-evidence" aria-label="Dispute">
          <div className="dispute-opener">
            <div>
              <p className="context-label">Dispute opened</p>
              <h3>
                {disputeOpener === actor
                  ? "You opened this dispute"
                  : `The ${disputeOpenerRole ?? "other trader"} asked for arbitration`}
              </h3>
              <p>
                {d.ruling
                  ? "The ruling is ready. Funds stay locked until the dispute payment completes."
                  : "Chat is closed while the platform reviews the case. Funds stay locked."}
              </p>
            </div>
          </div>
          {renewalFeeReview?.trade===trade.id&&renewalFeeReview.session===state.sessionActor&&renewalFeeReview.revision===trade.revision&&!showRenewalReview&&!needsRulingConsent&&
            <Button disabled={busy} onClick={()=>setShowRenewalReview(true)}>Review required escrow renewal</Button>}
          {renewalFeedback?.trade===trade.id&&<Notice tone="caution" role="status">
            {renewalFeedback.message} {!needsRulingConsent&&<Button disabled={busy} onClick={()=>void paidRenewal()}>Retry renewal</Button>}
          </Notice>}
          {!d.ruling ? (
            d.priorRuling ? <p>The award is saved. The platform will prepare the payment using the renewed escrow.</p> : evidenceSubmitted ? (
              <div className="dispute-review-gate" role="status">
                <Check aria-hidden="true" />
                <p className="context-label">Statement received</p>
                <h3>The platform is reviewing the case</h3>
                <p>
                  Your statement is final. The ruling will appear here when the platform finishes the review.
                </p>
                <p className="caption">
                  {submittedDisclosure === "all"
                    ? "You shared the full chat saved when the dispute opened."
                    : "You shared no chat messages."}
                  {Object.keys(d.evidence ?? {}).length > 1
                    ? " Both statements have arrived."
                    : " Waiting for their statement."}
                </p>
              </div>
            ) : (
              <div className="dispute-statement">
                <Field label="Statement for the platform" hint="Include the relevant facts. You can send this once and cannot edit it afterward.">
                  <textarea
                    maxLength={4000}
                    rows={4}
                    value={statement}
                    onChange={(event) => setStatement(event.target.value)}
                  />
                </Field>
                <fieldset className="evidence-choice">
                  <legend>Share chat with the platform</legend>
                  <label>
                    <input
                      type="radio"
                      name="chat-disclosure"
                      checked={chatDisclosure === "all"}
                      onChange={() => setChatDisclosure("all")}
                    />
                    <span>
                      <strong>Share the complete chat</strong>
                      <small>
                        Every message saved when the dispute opened, in its original order.
                      </small>
                    </span>
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="chat-disclosure"
                      checked={chatDisclosure === "none"}
                      onChange={() => setChatDisclosure("none")}
                    />
                    <span>
                      <strong>Share no chat</strong>
                      <small>Share your statement and trade records without chat messages.</small>
                    </span>
                  </label>
                </fieldset>
                <Button
                  variant="primary"
                  disabled={busy || !statement.trim()}
                  onClick={() => void shareEvidence()}
                >
                  Send my statement
                </Button>
                {evidenceError && (
                  <Notice tone="danger">{evidenceError}</Notice>
                )}
              </div>
            )
          ) : (
            <>
              <h3>Review the ruling</h3>
              {awarded?<DisputePayouts totals={awarded}/>:<strong>The signed ruling is saved.</strong>}
              {!rulingUsesBitcoin(trade)&&<p>
                {rulingSigner(trade,role)?"You can approve this payment with the platform. The other trader's signature is not required.":`No signature is needed from you. The ${requiredRulingExecutor(trade,d)??d.approvers} can approve the payment with the platform.`}
              </p>}
              {rulingSigner(trade, role) ? (
                !rulingConsent(trade, actor) ? (
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => void paidRenewal(undefined,true)}
                  >
                    {d.bitcoinRecoveryRuling===d.ruling?.command.command_id&&d.bitcoinRecoveryRuling?"Approve payment via Ark":"Approve dispute payment"}
                  </Button>
                ) : (
                  <p>{rulingUsesBitcoin(trade)?d.bitcoin?"Your approval for the unilateral exit is saved.":"You chose a unilateral exit. Review the fees to continue.":"Your approval for this ruling is saved."}</p>
                )
              ) : null}
              {((d.bitcoinRecoveryRuling && d.bitcoinRecoveryRuling===d.ruling?.command.command_id) || rulingUsesBitcoin(trade)) && (openedBitcoin!==trade.id+d.ruling?.command.command_id ? <Button onClick={()=>setOpenedBitcoin(trade.id+d.ruling?.command.command_id)}>Review unilateral exit</Button> : renderBitcoinDispute?.({trade,execution:rulingSigner(trade,role)&&(!d.rulingSelection||rulingUsesBitcoin(trade))?{state,action:wallet.bitcoinDispute,onTrade}:undefined}))}
            </>
          )}
        </section>
      )}
      {(conversation || d.dispute) && amounts}
      {!conversation && chatView && !chatReady && chatError && !securing && <Notice tone="caution" role="status">{chatError}</Notice>}
      {active && role && !chatReady && !chatError && !d.dispute && trade.state !== "funded" &&
        <TradeProgress message="Loading the signed conversation…" label="Loading chat" working={!busy}/>}

      {showRenewalReview&&renewalFeeReview?.trade===trade.id&&renewalFeeReview.session===recovery.current.sessionActor&&
        <Dialog open onClose={()=>{if(!busy)setShowRenewalReview(false);}} title={renewalFeeReview.fee?"Pay the escrow renewal fee?":"Renew the current escrow?"}
          footer={<Button variant="primary" disabled={busy||renewalFeeReview.revision!==trade.revision}
            onClick={()=>void paidRenewal(renewalFeeReview)}>{renewalFeeReview.fee?`Pay ${sats(String(renewalFeeReview.fee))} sats`:"Renew escrow"}</Button>}>
          <p>{renewalFeeReview.fee?"Ark takes the fee from your wallet.":"The current escrow needs a new signature to renew for free."} The principal and both deposits stay in escrow at their full amounts.</p>
          <dl className="value-list">
            <div><dt>Ark renewal fee</dt><dd>{sats(String(renewalFeeReview.fee))} sats</dd></div>
            {!!renewalFeeReview.fee&&<div><dt>Change to your wallet</dt><dd>{sats(String(renewalFeeReview.change))} sats</dd></div>}
          </dl>
        </Dialog>}
      {defaultReview&&role&&<Dialog open onClose={()=>setDefaultReview(undefined)} title={reviewMakerTimeout?"Recover your locked funds?":"Close the funding window?"}
        footer={<Button variant="primary" disabled={busy||!tradeReviewIsCurrent(defaultReview.consent,trade,actor,state.sessionActor)}
          onClick={()=>{const reviewed=defaultReview.consent;setDefaultReview(undefined);void run("cancel_early",reviewed,true);}}>{reviewMakerTimeout?"Return my funds":"Confirm funding closure"}</Button>}>
        <p>{reviewMakerTimeout?"The maker missed the funding deadline. Confirm to recover your full contribution.":"The funding window ended. You receive your full deposit and the seller’s deposit after the platform’s share."}</p>
        <dl className="value-list">
          <div><dt>{reviewMakerTimeout?"Your contribution returned":"To your wallet"}</dt><dd>{sats(String(defaultReview.consent.earlyReturn![roleOf(defaultReview.consent.trade,defaultReview.consent.actor)!]))} sats</dd></div>
          {split?<div><dt>Your share of the maker’s deposit</dt><dd>{sats(String(split.compensation))} sats</dd></div>
            :<div><dt>To the platform</dt><dd>{sats(String(defaultReview.consent.earlyReturn!.coordinator))} sats</dd></div>}
        </dl>
        {reviewMakerTimeout&&<p>{unlockAt&&unlockAt*1000>now
          ?<>The maker’s deposit unlocks {timeLeft(unlockAt,now)} (<time dateTime={new Date(unlockAt*1000).toISOString()}>{new Date(unlockAt*1000).toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"})}</time>). </>
          :unlockAt?"The maker’s deposit is already unlocked. ":""}Once the Ark operator confirms the payout, your share appears in your wallet automatically. No further action is needed.</p>}
      </Dialog>}
      <Dialog open={!!confirmation} onClose={()=>{if(!busy)setConfirmation(undefined);}}
        focusSelector={instructionsReview?"[data-dialog-heading]":undefined}
        title={reviewedSecure?"Secure trade?":financialReview?`Lock ${sats(String(reviewedAmount))} sats`:
          confirmation?.action==="paid"?"Confirm you sent the payment?":confirmation?.action==="cancel_early"?"Cancel and forfeit your deposit?":confirmation?.action==="return_cancelled"?"Return your locked funds?":confirmation?.action==="cancel"?"Request cancellation?":confirmation?.action==="refund"?"Agree to cancellation?":
          confirmation?.action==="accept_ruling"?"Approve dispute payment?":confirmation?.action==="release"?"Release Bitcoin?":confirmation?.action==="dispute"?"Open a dispute?":"Close this offer?"}
        footer={<div className="signing-review-actions">
          {priceChanged?<Button variant="primary" disabled={busy||rateLoading||reviewChanged||!offerAvailable}
            onClick={()=>{if(!marketRate||rateError)refreshMatchPrice();else if(quote)ask("match");else setConfirmation(undefined);}}>
            {rateLoading?"Updating price…":rateError?"Retry price update":"Review current price"}
          </Button>:<Button variant="primary" disabled={busy||reviewChanged||!instructionsAccepted||confirmation?.action==="match"&&!offerAvailable||!!financialReview&&(!state.connected||reviewedAmount>BigInt(state.availableSats??"0"))}
            onClick={()=>{
              if(!confirmation||!instructionsAccepted||confirmation.action==="match"&&!offerAvailable||!tradeReviewIsCurrent(confirmation,current.current,currentActor.current,recovery.current.sessionActor))return;
              if(confirmation.action==="match"&&!takeRateUsable(confirmation.terms.acceptedRate,at)){
                refreshMatchPrice();
                return;
              }
              setConfirmation(undefined);
              void run(confirmation.action,confirmation);
            }}>
            {reviewedSecure?"Confirm and secure trade":financialReview?`Lock ${sats(String(reviewedAmount))} sats to escrow`:confirmation?.action==="cancel_early"?`Cancel and pay ${sats(String(reviewedCompensation+(reviewedEarlyReturn?.coordinator??0n)))} sats`:confirmation?.action==="return_cancelled"?"Return my funds":confirmation?.action==="cancel"?"Ask to cancel":confirmation?.action==="paid"?"Confirm payment sent":confirmation?.action==="accept_ruling"?"Confirm dispute payment":confirmation?.action==="release"?"Confirm payment and release":confirmation?.action==="dispute"?"Open dispute":confirmation?.action==="withdraw"?"Close offer":"Agree and return funds"}
          </Button>}
          <Button variant="quiet" onClick={()=>setConfirmation(undefined)}>Back to trade</Button>
        </div>}>
        <div className="form-stack trade-signing-review">
          {priceChanged&&<p role="status">{rateError||"This price has expired. Review the current amount before locking funds."}</p>}
          {reviewChanged&&<p role="status">This trade changed. Return to the trade to review the updated terms.</p>}
          {confirmation?.action==="paid"&&<p>Confirm that you sent {fiat(confirmation.trade.fiat_minor,confirmation.trade.fiat_currency)} {confirmation.trade.fiat_currency} to the seller.</p>}
          {confirmation&&confirmation.action!=="paid"&&<TradeSigningReview trade={confirmation.trade} action={confirmation.action} actor={confirmation.actor} appearance={confirmation.action==="match"?confirmation.choice.appearance:undefined}/>}
          {financialReview?<>
            {reviewedSecure&&<p>Move your existing {sats(String(financialReview.lockedDeposit))}-sat deposit into the matched escrow, then lock {sats(String(reviewedAmount))} sats for the sale.</p>}
            {financialReview.action==="match"&&(
              <section className="offer-persona-choice taker-persona-choice" aria-label="Your name and picture for this trade">
                <Persona publicKey={financialReview.actor||financialReview.trade.maker} appearance={financialReview.choice.appearance} size={40}/>
                <div className="offer-persona-copy">
                  <Button variant="quiet" disabled={busy||!!actionError} onClick={()=>{
                    const appearance=freshPersonaAppearance();
                    setCandidateAppearance(appearance);
                    setConfirmation(review=>review?.action==="match"?{...review,choice:{...review.choice,appearance}}:review);
                    feedbackCue("selection");
                  }}>Change persona</Button>
                </div>
              </section>
            )}

            {roleOf(financialReview.trade,financialReview.actor)==="buyer"&&<p>When payment opens, your wallet authorizes one free renewal to keep the Bitcoin and both deposits in escrow while you’re offline.</p>}
            {financialReview.action==="match"&&<div>
                <p>Payment window · {formatWindow(financialReview.terms.paymentOptions?.find(o=>o.method===financialReview.choice.method)?.seconds??0)}<br/>Once escrow is ready, the buyer must send payment and the seller must confirm receipt within this time frame.</p>
            </div>}
            <Disclosure title="Trade terms">
              {financialReview.trade.state==="draft"&&<p>{fiat(financialReview.terms.minimumFiat,financialReview.trade.fiat_currency)}{financialReview.terms.minimumFiat!==financialReview.trade.maximum_fiat_minor?`–${fiat(financialReview.trade.maximum_fiat_minor!,financialReview.trade.fiat_currency)}`:""} {financialReview.trade.fiat_currency} · {paymentMethod(financialReview.terms.paymentMethod)?.name}</p>}
              {financialReview.action==="match"&&<PaymentTerms method={financialReview.choice.method} premiumBps={financialReview.terms.premiumBps}/>}
              <dl className="value-list">
                {financialReview.action==="match"&&<><div><dt>Trade amount</dt><dd>{sats(financialReview.trade.principal_sats)} sats</dd></div><div><dt>Payment</dt><dd>{fiat(financialReview.trade.fiat_minor,financialReview.trade.fiat_currency)} {financialReview.trade.fiat_currency}</dd></div></>}
                {financialReview.action!=="match"&&financialReview.terms.directFunding&&<div><dt>Funding window after match</dt><dd>{formatWindow(financialReview.terms.directFunding.fundingWindow)}</dd></div>}
                <div><dt>{financialReview.trade.state==="draft"&&financialReview.terms.minimumFiat!==financialReview.trade.maximum_fiat_minor?"Platform fee at maximum · 0.5%":"Platform fee"}</dt><dd>{financialReview.estimatedFee?"≈ ":""}{sats(String(financialReview.fee))} sats</dd></div>
              </dl>
              {financialReview.action==="match"&&<>

                {financialReview.terms.acceptedRate&&<p>Rate on acceptance: 1 BTC = {Number(adjustedRate(financialReview.terms.acceptedRate,financialReview.terms.premiumBps)).toLocaleString("en-US",{maximumFractionDigits:8})} {financialReview.trade.fiat_currency} · {premiumLabel(financialReview.terms.premiumBps)} · Yadio, {new Date(financialReview.terms.acceptedRate.as_of).toLocaleTimeString()}.</p>}
                <p>Your wallet locks this contribution before matching. You can recover it in full if another take wins or the maker does not secure the trade in time.</p>
              </>}
              {financialReview.trade.state==="draft"&&roleOf(financialReview.trade,financialReview.actor)==="seller"&&<p>Keep about {sats(financialReview.trade.principal_sats)} sats available to fund the sale when someone accepts.</p>}
            </Disclosure>
            {instructionsReview&&<section className="contract-description">
              <h3>Maker’s instructions</h3>
              <p className="contract-description-text">{instructionsReview.terms.contractDescription}</p>
              <label className="contract-description-consent">
                <input type="checkbox" checked={instructionsAccepted} disabled={busy||!!reviewChanged}
                  onChange={event=>setAcceptedReview(event.target.checked?instructionsReview:undefined)} />
                I’ve read and accept the maker’s instructions.
              </label>
            </section>}
          </>:confirmation?.action==="cancel_early"?<>
            <p>Cancel before payment is ready and pay a {sats(String(reviewedCompensation+(reviewedEarlyReturn?.coordinator??0n)))}-sat penalty. This cannot be undone.</p>
            <p>The other trader receives {sats(String(reviewedCompensation))} sats and the platform receives {sats(String(reviewedEarlyReturn?.coordinator??0n))} sats.</p>
          </>:confirmation?.action==="return_cancelled"?<>
            <p>Return your contribution without a fee. The other trader's compensation payment is separate.</p>
          </>:confirmation?.action==="dispute"?<>
            <p>
              {confirmation.trade.state==="matched"
                ? "Ask the platform to review the locked funds before fiat payment begins."
                : "Open a dispute if you and the other trader cannot agree about the payment."}
            </p>
            <ul className="dialog-consequences">
              <li>Chat closes. The conversation so far is saved for the dispute.</li>
              <li>Each trader can send one statement with the full saved chat or no chat.</li>
              <li>You authorize the platform to renew the locked funds once at no fee, even if you’re offline. The trade amount and both deposits stay locked under the same rules.</li>
              <li>The platform can divide the trade amount and both deposits between the two traders. The platform dispute fee can take up to 100% of these funds. No separate trade fee applies.</li>
            </ul>
          </>:confirmation?.action==="accept_ruling"?null:confirmation?.action==="withdraw"?<>
            <p>Close this offer and return your locked deposit. No fee.</p>
          </>:<p>{confirmation?.action==="cancel"?"Ask the other trader to cancel. Funds return only if you both agree. You can keep using chat.":
            confirmation?.action==="release"?"Confirm you have received the agreed payment. This sends the Bitcoin to the buyer.":
            "Return each trader's locked funds without a fee or penalty. Agree only if no payment is owed."}</p>}
          {reviewChanged&&<Notice tone="caution">This trade changed. Close this review and check the updated terms.</Notice>}

        </div>
      </Dialog>
    </>
  );
}
