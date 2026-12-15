import {missingSats,type FundingRequest} from "./funding-request";
import {PersonaChoice} from "./PersonaChoice";
import {activeSignerAfter,CHAIN} from "../deployment";
import {diagnosticStage} from "../diagnostics/tap";
import {captureTradeReview,reviewAfterRenewalApproval,sameReviewTerms,tradeReviewIsCurrent,type TradeReview} from "./signing";
import {formatWindow,timeLeft} from "../ui/time";
import {satsForFiat,quotedOfferRange,currencyMinor,minorText,paymentMethod,inactiveDraft,expiredOffer,premiumLabel,premiumPercent,adjustedRate,type ExchangeRate,type OfferTerms} from "./catalog";
import type {marketRates} from "./client";
import {takeRateUsable,verifyRate} from "./rates";
import {useEffect, useLayoutEffect, useMemo, useRef, useState,type ComponentProps,type ReactNode} from "react";
import type { WalletState } from "../wallet/types";
import { FinancialBusy, FinancialPending, PublishRefusal, WalletPaymentPending } from "../wallet/types";
import {
  details,escrowRenewalPolicy,tradeMembershipRequired,
  contributionTotal,
  fundingContributions,
  canCancelEarly,
  makerPenalty,makerTimeoutSplit,disputeWindowOpen,fundingClosurePlan,earlyReturnSummary,sellerFunded,
  roleOf,
  rulingSigner,
  requiredRulingExecutor,
  rulingConsent,
  rulingUsesBitcoin,
  selectTradeAmount,
  validateTradePolicy,
  type TradeDetails,
} from "./model";
import {ESCROW_RENEWAL_WINDOW_MS,rotationTarget} from "./lifecycle";
import { sats, fiat, POLICY, type Trade } from "../protocol";
import { Persona, freshPersonaAppearance } from "../ui/Persona";
import { closedTrade,agreedTimePassed,emptyTradeChat,fundingWaiting,estimatedTrade,tradePeople,tradeRoomStatus } from "./view";
import {chatDeadline} from "./payment-timing";
import {DeadlineChip,TradeWorking} from "./TradeNavigation";
import {useNow} from "../ui/time";
import { Button, Dialog, Disclosure, Empty, Field, HelpTip, Notice } from "../ui/controls";
import { ArrowDown, Check, Copy, MessageSquare } from "lucide-react";
import {appVisible,mobileShell} from "../installed";
import {TradeExchange} from "./TradeExchange";
import {ArbiterChat} from "./CaseChat";
import {StatementDeadline} from "./StatementDeadline";
import {useBankingReturn} from "./useBankingReturn";
import { feedbackCue, feedbackHaptic } from "../ui/feedback";
import {DisputePayouts} from "./DisputeAllocation";
import {depositSats,allocateContributions,validFundingWindow,DEFAULT_ECONOMICS,percentText,saleReserveIssue} from "./terms";
import {OfferAvailabilityControls,type OfferAvailability} from "./TradeLists";
import {TradeSigningReview} from "./SigningReview";
import {PaymentTerms,MethodChoices} from "./PaymentMethod";

export type TradeRoomActions = Pick<typeof import("../wallet/client").wallet,
  "tradeIdentity" | "prepareTrade" | "prepareMarketplace" | "tradeAction" | "escrowRenewal" | "tradeChat" | "sendTradeChat" | "caseChat" | "tradeEvidence" | "bitcoinDisputeDelivery" | "bitcoinDisputeState" | "bitcoinDispute">;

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
  funding, onFunding,
  onWallet,
  onRecovery,
  onEditOfferTiming,
  chatRevision,
  caseReply,
  chatDraft,
  chatHistory,
  updateChatDraft,
  visible=true,
  connectionProblem=false,
  receivedAt,
  confirmed=false,
  availability,
  available=true,
  closeReview,
  at,
  renderBitcoinDispute,
}: {
  wallet: TradeRoomActions;
  readRate: ReturnType<typeof marketRates>;
  trade: Trade;
  terms: TradeDetails;
  preferredMethod?:string;
  state: WalletState;
  ownActor?: string;
  onTrade: (t: Trade) => void;
  onActor: (actor: string) => void;
  funding?:FundingRequest;
  onFunding?:(request?:FundingRequest)=>void;
  onWallet: () => void;
  onRecovery: () => void;
  onEditOfferTiming?:(trade:Trade,changes?:Partial<Pick<OfferTerms,"publicDuration"|"paymentOptions">>)=>void;
  chatRevision: number;
  caseReply?:string;
  chatDraft?:ChatDraft;
  chatHistory?:ChatHistoryCache;
  updateChatDraft?:(update:(old:ChatDraft)=>ChatDraft)=>void;
  visible?:boolean;
  connectionProblem?:boolean;
  receivedAt: number;
  confirmed?:boolean;
  availability:OfferAvailability;
  available?:boolean;
  closeReview?:string;
  at?:number;
  renderBitcoinDispute?:(props:ComponentProps<typeof import("../wallet/BitcoinDispute").BitcoinDisputeImport>)=>ReactNode;
}) {
  const chatClosesAt=chatDeadline(d);
  const upcoming=[d.fundingDeadline,d.deadline,chatClosesAt,d.statementDeadline].filter((time):time is number=>!!time&&time*1000>Date.now());
  const deadline=trade.state==="draft"?d.draftExpiresAt:["listed","paused"].includes(trade.state)?d.publicUntil:
    upcoming.length?Math.min(...upcoming):d.deadline??d.fundingDeadline;
  const clock=useNow(at===undefined&&(deadline||d.statementDeadline||d.publicUntil||d.draftExpiresAt)?30_000:0,
    at===undefined?((deadline?deadline*1000:undefined)):undefined);
  const now=at??clock;
  const chatReadOnly = !!chatClosesAt && now>=chatClosesAt*1000;
  const agreedTimeElapsed=["funded","payment_sent"].includes(trade.state)&&agreedTimePassed(trade,now,d);
  const conversationScope=JSON.stringify([state.sessionActor,ownActor,trade.id,d.generation,trade.maker,trade.taker]);
  const chatScope = `${conversationScope}:${trade.state}:${d.locks.map(l=>`${l.txid}:${l.vout}`).join(",")}`;
  const actor = ownActor ?? "";
  const isParticipant=!!ownActor&&(ownActor===trade.maker||ownActor===trade.taker);
  const evidenceSubmitted = !!d.evidence?.[actor];
  const statementExpired = !!d.statementDeadline && now>=d.statementDeadline*1000;
  const statementField = useRef<HTMLTextAreaElement>(null);
  const [renewalFeeReview,setRenewalFeeReview]=useState<{id:string;fee:number;change:number;trade:Trade;actor:string;session?:string}>();
  const currentRenewal=renewalFeeReview&&renewalFeeReview.actor===actor&&renewalFeeReview.session===state.sessionActor&&
    sameReviewTerms(renewalFeeReview.trade,trade);
  const [openedBitcoin,setOpenedBitcoin]=useState<string>();
  const [showRenewalReview,setShowRenewalReview]=useState(false);
  const [renewalFeedback,setRenewalFeedback]=useState<{scope:string;message:string;requested:boolean;approval:boolean}>();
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
  const retiredOffer=!!activeSignerAfter(d.operator);
  const fundingTermsAvailable=!retiredOffer&&trade.policy_id===POLICY&&!!d.directFunding&&validFundingWindow(d.directFunding.fundingWindow);
  const offerAvailable=available&&trade.state==="listed"&&fundingTermsAvailable&&!expiredOffer(trade,now);
  const currentOfferAvailability=useRef(offerAvailable);
  currentOfferAvailability.current=offerAvailable;
  const [openedReview,setConfirmation]=useState<TradeReview>();
  const confirmation=useMemo(()=>reviewAfterRenewalApproval(openedReview,trade),[openedReview,trade]);
  const [acceptedReview,setAcceptedReview]=useState<TradeReview>();
  const [defaultReview,setDefaultReview]=useState<TradeReview>();
  const currentActor=useRef(actor);
  currentActor.current=actor;
  const [selectedAmount,setSelectedAmount]=useState<string>();
  useEffect(()=>setSelectedAmount(undefined),[trade.id]);
  useEffect(()=>{if(offerAvailable&&confirmation?.action==="match")void wallet.prepareTrade(trade).catch(()=>{});},[offerAvailable,confirmation?.action,trade.id,d.generation,state.sessionActor]);
  const [marketRate,setMarketRate]=useState<ExchangeRate>(),[rateError,setRateError]=useState(""),[rateLoading,setRateLoading]=useState(false),[rateTick,setRateTick]=useState(0);
  const [renewOfferQuote,setRenewOfferQuote]=useState<{trade:Trade;rate:ExchangeRate;amount:bigint;session?:string}>();
  function currentOfferReview(offer:Trade,session:string|undefined){
    return recovery.current.sessionActor===session&&currentActor.current===offer.maker&&sameReviewTerms(offer,current.current);
  }
  async function reviewReturnedOffer(){
    setActionError(undefined);
    setWorking("Checking renewal…");
    try{
      const rate=await readRate(trade.fiat_currency,new AbortController().signal,true);
      verifyRate(rate,d.arbiter,true);
      if(!currentOfferReview(trade,state.sessionActor))return;
      const quote={trade,rate,session:state.sessionActor,amount:depositSats(BigInt(satsForFiat(trade.maximum_fiat_minor!,rate,d.premiumBps)),trade.economics)};
      if(trade.state==="withdrawn")setRenewOfferQuote(quote);
      else await renewReturnedOffer(quote);
    }catch(error){setActionError({error:error instanceof Error?error:new Error("Could not check the renewal.")});}
    finally{setWorking("");}
  }
  async function renewReturnedOffer(quote=renewOfferQuote){
    if(!quote||!currentOfferReview(quote.trade,quote.session))return;
    feedbackCue("commit");
    setRenewOfferQuote(undefined);setWorking("Renewing offer…");
    try{
      await wallet.prepareMarketplace();
      if(!currentOfferReview(quote.trade,quote.session))return;
      const reply=await wallet.tradeAction({trade:quote.trade,action:"renew_offer",rate:quote.rate});
      if(reply.trade&&current.current.id===quote.trade.id&&recovery.current.sessionActor===quote.session)onTrade(reply.trade);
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
    if(agingQuote&&visible&&offerAvailable&&!busy&&!funding)refreshMatchPrice();
  },[agingQuote,visible,offerAvailable,busy,!!funding]);
  useEffect(()=>{
    if(!offerAvailable||isParticipant)return;
    const abort=new AbortController();setRateLoading(true);setRateError("");
    readRate(trade.fiat_currency,abort.signal,rateTick>0).then(value=>{if(abort.signal.aborted)return;verifyRate(value,d.arbiter,true,at);
      if(!takeRateUsable(value,at))throw new Error("Waiting for a newer exchange rate. Try again shortly.");
      setMarketRate(value);}).catch(e=>{if(!abort.signal.aborted)setRateError(e.message);}).finally(()=>{if(!abort.signal.aborted)setRateLoading(false);});
    return ()=>abort.abort();
  },[trade.id,offerAvailable,trade.fiat_currency,isParticipant,state.sessionActor,rateTick,at,d.arbiter]);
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
  const peerPortrait = useRef<HTMLDivElement>(null);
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
    if (!actor || !role || foregroundAction || closed || trade.state === "matched" || trade.state==="releasing"&&role==="seller") return;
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
  }, [trade.id, trade.revision, trade.state, actor, foregroundAction, tick,state.sessionActor,state.recoveryRevision,state.tradeSync?.id===trade.id?state.tradeSync.revision:undefined]);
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
        const liveRefresh=history.revision>=0&&chatView==="live";
        history.revision=chatRevision;history.tick=chatTick;history.connected=state.connected;
        const rows=reply.messages??[],confirmed=new Set(rows.map(row=>row.id));
        const append=history.loaded&&!d.dispute;
        history.loaded=true;
        if(rows.length)history.cursor=rows[rows.length-1].id;
        const seen=new Set(transcript.map(row=>row.id));
        const next=!append?rows:rows.length?[...transcript,...rows.filter(row=>!seen.has(row.id))]:transcript;
        if(liveRefresh && rows.some(row=>row.actor!==actor && !row.pending && !seen.has(row.id))
          && appVisible() && !matchMedia("(prefers-reduced-motion: reduce)").matches){
          peerPortrait.current?.querySelector(".identity-portrait")?.animate([
            {outline:"2px solid var(--accent)",outlineOffset:"0"},
            {outline:"1px solid transparent",outlineOffset:"6px"},
          ],{duration:380,easing:"ease-out"});
        }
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
    let before = review?.trade??current.current;
    const session=recovery.current.sessionActor;
    try {
      if(action==="match"&&!currentOfferAvailability.current)throw new Error("This offer is no longer available.");
      if (action !== "sync") feedbackCue("commit");
      if(!['paid','decline','retract','sync'].includes(action))
        await wallet.prepareMarketplace();
      if(review?.action==="release"){
        review=reviewAfterRenewalApproval(review,current.current)!;
        before=review.trade;
      }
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
    if(d.statementDeadline&&(at??Date.now())>=d.statementDeadline*1000)return;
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
          : "Your statement could not be confirmed. Check the dispute and try again.",
      );
      feedbackCue("reject");
    } finally {
      setWorking("");
    }
  }
  async function paidRenewal(review?:NonNullable<typeof renewalFeeReview>,action:"background"|"check"|"ruling"="background"){
    const requested=!!review||action!=="background";
    const selected=current.current,session=recovery.current.sessionActor,owner=currentActor.current;
    if(review&&(!sameReviewTerms(review.trade,selected)||review.actor!==owner||review.session!==session))return;
    if(review)feedbackCue("commit");
    checkedRenewal.current=renewalScope;
    if(requested)setWorking(review?"Approving escrow renewal…":"Checking escrow…");
    setRenewalFeedback(undefined);
    try{
      await wallet.prepareMarketplace();
      if(recovery.current.sessionActor!==session||currentActor.current!==owner||!sameReviewTerms(selected,current.current))return;
      const reply=await wallet.escrowRenewal(selected,review?.id);
      if(recovery.current.sessionActor!==session||currentActor.current!==owner||current.current.id!==selected.id)return;
      if(reply.trade){setRenewalFeeReview(undefined);onTrade(reply.trade);}
      else if(reply.renewalFeeReview?.id){
        if(!sameReviewTerms(selected,current.current))return;
        setRenewalFeeReview({...reply.renewalFeeReview,trade:selected,actor:owner,session});
        setShowRenewalReview(requested);
      }else if(sameReviewTerms(selected,current.current)){
        setRenewalFeeReview(undefined);
        if(action==="ruling")ask("accept_ruling");
      }
    }catch(error){
      if(recovery.current.sessionActor===session&&current.current.id===selected.id&&(review||current.current.revision===selected.revision)){
        setShowRenewalReview(false);
        setRenewalFeeReview(undefined);
        // A refused fee can advance the trade revision while the same escrow still needs approval.
        if(review)feedbackCue("reject");
        setRenewalFeedback({scope:review?chatScope:renewalScope,approval:!!review,requested,message:error instanceof Error?error.message:"Could not check escrow renewal."});
      }
    }finally{if(requested)setWorking("");}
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
  const waitingForMakerPairing=!!d.directFunding&&trade.state==="matched"&&!d.makerBondPaired&&!d.outcome;
  const buyerAutoPair=waitingForMakerPairing&&actor===trade.maker&&!!d.directFunding?.autoPairBuyer;
  const sellerSecureReview=waitingForMakerPairing&&actor===trade.maker&&role==="seller";
  const closurePlan=fundingClosurePlan(trade,actor,now,d);
  const makerTimeoutAvailable=!!closurePlan?.details.makerTimeout;
  const targets = useMemo(()=>
    role && (!waitingForMakerPairing||sellerSecureReview) && !d.outcome && ["draft", "matched"].includes(trade.state)
      ? fundingContributions(trade, actor, d)
      : [],[trade,actor,d,role,waitingForMakerPairing,sellerSecureReview]);
  const lockAmount = contributionTotal(targets);
  const saleReserve=actor===trade.maker&&role==="seller"?d.directFunding?.autoPairSellerMaxSats:undefined;
  // A reserved sale stays in the wallet and is omitted from availableSats.
  // Publication creates the reserve. A manual match can use it for this trade.
  const reserve=BigInt(saleReserve??0);
  const reserveIssue=saleReserve&&sellerSecureReview?saleReserveIssue(reserve,lockAmount):undefined;
  const walletNeeded=trade.state==="draft"?lockAmount+reserve:
    sellerSecureReview?(lockAmount>reserve?lockAmount-reserve:0n):lockAmount;
  const retiredDraft=retiredOffer&&trade.state==="draft"&&!pendingFunding&&!progress?.pending;
  const needsFunding = targets.length > 0&&!retiredDraft;
  const missingReport=trade.state==="payment_sent"&&!d.paymentReport;
  const rotating=!!rotationTarget(d);
  const sellerCanRelease=trade.state==="payment_sent"&&role==="seller"&&!missingReport;
  const ownFundingPending=!!d.funding?.[actor]||!!(progress?.pending&&progress.funding);
  // Display only: the next move is ours, so our face is Attentive and theirs is
  // Curious. It grants no authority and changes no state.
  const myTurn =
    needsFunding ||
    (role === "buyer" && trade.state === "funded") ||
    sellerCanRelease;
  const retryMatch = offerAvailable && !role;
  const workerFailure = progress?.error;
  const savedTake=!role&&progress?.takeRecovery;
  const failure = actionError?.error || (!savedTake&&(error instanceof FinancialPending||workerFailure||!connectionProblem)
    ? error || (progress?.error?new Error(progress.error):undefined) : undefined);
  const checking = failure instanceof FinancialPending;
  const continueTake = retryMatch && !!d.directFunding && checking;
  const retryFunding = actionError?.fundingAction === (trade.state==="draft"?"publish":"lock") &&
    needsFunding && !fundingWindowClosed && !d.funding?.[actor]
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
  const economics=trade.economics??DEFAULT_ECONOMICS;
  const rangeOffer=d.minimumFiat!==trade.maximum_fiat_minor;
  const liveRange=useMemo(()=>taking&&marketRate?.currency===trade.fiat_currency?
    quotedOfferRange(d.minimumFiat,trade.maximum_fiat_minor!,marketRate,d.premiumBps??0,trade.maker_bond_sats,trade.maker_role==="seller",economics):undefined,
    [taking,marketRate,trade,d,economics]);
  const enteredAmount=selectedAmount??minorText(liveRange?.minimum??d.minimumFiat,trade.fiat_currency);
  const {quote,selectedFiat,selectionError,takeAmount}=useMemo(()=>{
    if(!taking)return {quote:trade};
    let selectedFiat:string|undefined;
    try{
      selectedFiat=rangeOffer?currencyMinor(enteredAmount,trade.fiat_currency):d.minimumFiat;
      if(!marketRate)throw new Error(rateError||"Getting the current exchange rate…");
      const quote=selectTradeAmount(trade,selectedFiat,marketRate,d);
      return {quote,selectedFiat,takeAmount:contributionTotal(fundingContributions(quote,actor,undefined,true))};
    }catch(e){return {selectedFiat,selectionError:e instanceof Error?e.message:"Check the selected amount."};}
  },[taking,rangeOffer,enteredAmount,trade,d,marketRate,rateError,actor]);
  const ownBitcoinAddress=role&&(role===trade.maker_role?d.maker:d.taker)?.bitcoinAddress;
  const awarded=d.allocation?allocateContributions(trade,d.allocation):undefined;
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
  const lockedDeposit = d.locks.some(lock=>lock.role===bondRole) ? BigInt(actor===trade.maker?trade.maker_bond_sats:trade.taker_bond_sats) : 0n;
  const early=d.earlyCancellation,earlyLeg=early?.returns[actor],cancelledByMe=early?.consent.command.actor===actor;
  const makerTimeout=early?.makerTimeout===true;
  const retryEarly=!actionError?.defaultClosure&&actionError?.earlyAction==="cancel_early"&&canCancelEarly(trade,actor,d)?"cancel_early":
    actionError?.earlyAction==="return_cancelled"&&d.outcome==="early_refund"&&!earlyLeg?"return_cancelled":undefined;
  const earlyReturn=useMemo(()=>earlyReturnSummary(trade,actor,d),[trade,actor,d]);
  const peerCompensation=earlyReturn?.compensation??0n,penaltyFee=earlyReturn?.platformFee??0n;
  const cancelBond=peerCompensation+penaltyFee;
  const paysPenalty=makerTimeout?actor===trade.maker:cancelledByMe;
  const depositReturn=paysPenalty?lockedDeposit-cancelBond:terminalOutcome?lockedDeposit:deposit-myFee;
  const refundToMe = BigInt(d.locks.find(lock=>lock.role===bondRole)?.value??0);
  const estimatedAmount = estimatedTrade(trade);
  const waitingForMatch = trade.state === "listed" && actor === trade.maker && !expiredOffer(trade, now, d);
  const exceptional = !!(terminalOutcome || d.dispute || d.cancellation);
  const fundingLabel = sellerSecureReview?`Lock ${sats(String(lockAmount))} sats`:`Lock ${sats(String(lockAmount))} sats${trade.state==="draft"?" and publish offer":""}`;
  const required=takeAmount??walletNeeded;
  const shortfall=missingSats(required,state.availableSats);
  const needsFunds=shortfall>0n&&!busy&&!checking&&!ownFundingPending&&!pendingFunding&&
    !fundingWindowClosed&&!inactiveDraft(trade,now)&&(needsFunding||taking&&!!quote);
  const [resumeTake,setResumeTake]=useState(false);
  function addFunds(){
    if(!onFunding){onWallet();return;}
    // Pin the displayed selection, including a range's implicit minimum.
    if(taking&&rangeOffer)setSelectedAmount(enteredAmount);
    setConfirmation(undefined);
    onFunding({tradeID:trade.id,revision:trade.revision,amount:String(shortfall),required:String(required),
      action:taking?"match":trade.state==="draft"?"publish":"lock"});
  }
  const fundButton=<Button variant="primary" disabled={!state.connected||taking&&(!selectedMethod||!actor||rateLoading||!!selectionError)}
    onClick={addFunds}>Receive {sats(String(shortfall))} sats</Button>;
  const ask=(action:TradeReview["action"])=>{
    if(action==="match"&&(!taking||!quote))return;
    if(action==="match"&&!takeRateUsable(marketRate,at)){refreshMatchPrice();return;}
    feedbackCue("selection");
    setConfirmation(action==="match"&&quote
      ? captureTradeReview(quote,actor,state.sessionActor,{action,offer:trade,choice:{appearance:candidateAppearance,method:selectedMethod}})
      : action!=="match"?captureTradeReview(trade,actor,state.sessionActor,{action}):undefined);
  };
  useEffect(()=>{
    if(!funding)return;
    const eligible=visible&&!fundingWindowClosed&&!inactiveDraft(trade,now)&&
      (funding.action==="match"?taking:needsFunding&&!ownFundingPending);
    if(!eligible){onFunding?.();return;}
    if(!funding.funded)return;
    onFunding?.();
    if(busy||!state.connected||!actor||pendingFunding||checking)return;
    // Receiving cannot authorize a spend. Recompute terms and require a new
    // review, even if the old quote still looks usable.
    if(funding.action==="match"){
      refreshMatchPrice();
      setResumeTake(true);
    }else if(!shortfall)ask(funding.action);
  },[funding,visible,trade,now,taking,needsFunding,ownFundingPending]);
  useEffect(()=>{
    if(!resumeTake)return;
    if(visible&&taking&&!busy&&!rateError&&(rateLoading||!marketRate))return;
    setResumeTake(false);
    if(visible&&taking&&!busy&&quote&&!rateError&&!shortfall&&actor&&selectedMethod&&state.connected&&!checking&&!confirmation)
      ask("match");
  },[resumeTake,visible,taking,rateLoading,rateError,marketRate,busy]);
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
  const reviewedSecure=confirmation?.action==="lock"&&!!confirmation.terms.directFunding&&
    confirmation.actor===confirmation.trade.maker&&confirmation.trade.maker_role==="seller"&&!confirmation.terms.makerBondPaired;
  const financialReview=confirmation?.funding?confirmation:undefined;
  const reviewedEconomics=confirmation?.trade.economics??DEFAULT_ECONOMICS;
  const reviewedEarlyReturn=confirmation?.earlyReturn;
  const reviewedRole=confirmation&&roleOf(confirmation.trade,confirmation.actor);
  const reviewedCompensation=reviewedEarlyReturn&&reviewedRole?reviewedEarlyReturn[reviewedRole==="buyer"?"seller":"buyer"]:0n;
  const reviewChanged=confirmation&&!tradeReviewIsCurrent(confirmation,trade,actor,state.sessionActor);
  const priceChanged=confirmation?.action==="match"&&(!takeRateUsable(confirmation.terms.acceptedRate,at??Date.now())||
    confirmation.terms.acceptedRate?.signature!==marketRate?.signature);
  const reviewedOption=confirmation?.action==="match"?confirmation.terms.paymentOptions?.find(o=>o.method===confirmation.choice.method):undefined;
  const instructionsReview=confirmation?.action==="match"&&confirmation.terms.contractDescription?confirmation:undefined;
  const instructionsAccepted=!instructionsReview||!reviewChanged&&acceptedReview===instructionsReview;
  const cancellationRequester = d.cancellation?.command.actor === actor;
  const cancellationWaiting = cancellationRequester
    ? "You asked to cancel. Waiting for the other trader to agree or decline."+(chatReadOnly?"":" You can keep using chat.")
    : "The other trader asked to cancel. Agree only if no payment is owed.";
  const waiting = missingReport
      ? "The buyer’s signed payment report is missing. Reopen this trade to check again."
    : agreedTimeElapsed && trade.state==="payment_sent"
      ? "The agreed payment and confirmation time has passed. The payment report still counts. The seller can release Bitcoin after checking receipt."
    : agreedTimeElapsed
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
            ? trade.maker_role==="seller"?"Waiting for confirmation of the seller’s Bitcoin and deposit.":"Waiting for confirmation of the offer deposit."
            : pendingFunding
            ? fundingWindowClosed?"The funding window ended. Checking the saved attempt before closing the trade.":"Waiting for confirmation of the locked funds."
            : fundingWindowClosed&&!d.makerBondPaired
              ? "The funding window has ended."
              : actor===trade.maker && role==="seller" && needsFunding && !sellerSecured
                ? saleReserve
                  ? reserveIssue==="overLimit"?"The new quote exceeds the amount set aside. Review the sale before funding."
                    :reserveIssue==="smallChange"?"The new quote would leave less than 330 sats in change. Review funding to continue."
                    :"Your unlocked wallet will try to fund this sale. You can also review it now."
                  : "The taker is waiting for you. Lock your funds to send payment instructions in chat."
              : waitingForMakerPairing ? actor===trade.taker?"Waiting for maker approval":buyerAutoPair?"Securing your offer deposit…":"Your offer was accepted. Secure the trade to continue."
              : needsFunding
              ? "Your offer was accepted. Lock your share of the funds to continue."
              : sellerSecured && chatReady
                ? undefined
                : fundingWaiting(trade, d.locks,!!d.makerBondPaired)
          : trade.state === "funded" && !chatReady
            ? "Checking the locked funds before opening chat."
            : trade.state === "funded"
              ? rotating?"Escrow is renewing. Wait before sending payment.":undefined
              : trade.state === "payment_sent"
                ? rotating?"Escrow is renewing before release.":role === "seller"
                  ? `The buyer reported paying ${fiat(trade.fiat_minor,trade.fiat_currency)} ${trade.fiat_currency}. Check that you received it before releasing Bitcoin.`
                  : "Waiting for seller confirmation and Bitcoin release"
                : trade.state === "withdrawing"
                  ? `Returning your ${sats(trade.maker_bond_sats)}-sat deposit.${d.released?" Keep this offer open.":""}`
                  : trade.state === "withdrawn"
                    ? "Your full deposit has returned to your wallet."
                    : trade.state === "cancelling"
                      ? cancellationWaiting
                      : trade.state === "refunding"
                        ? makerTimeout?undefined:early?earlyLeg?.observed?cancelledByMe?"Your cancellation payment is confirmed.":"Your funds have returned.":earlyLeg?"Completing your saved payment.":"The trade was cancelled. Collect your locked funds below.":role==="seller"?"Completing the agreed return of funds.":"Waiting for the seller to complete the agreed return of funds."
                        : trade.state === "refunded"
                          ? early?"The cancellation payments are confirmed.":"Locked funds have returned. No fee or penalty was charged."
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
  const reconcilePairing=trade.state==="matched"&&actor===trade.taker&&d.outcome==="pairing"&&!!d.pairingConsent;
  const actionStatus = savedTake?progress.stage:waitingOnMaker?"Waiting for maker approval":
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
    role === "buyer" && !!d.makerBondPaired && d.locks.length === 2
  );
  const advancingContribution = !!working || !!(progress?.pending && (progress.funding||d.outcome==="pairing"));
  const openingWallet=!state.connected&&state.preparation?.phase==="connecting";
  const verificationIssue = verifyingSecurity && (
    (trade.state === "funded" || sellerSecured) && chatError ||
    (failure ? "Securing this trade is paused." : !state.connected&&!openingWallet ? "Reconnect your wallet to continue securing this trade." : "")
  );
  const securityStatus = advancingContribution ? actionStatus
    : verificationIssue || (verifyingSecurity ? openingWallet?"Opening wallet and loading conversation…":"Securing trade funds…" : waiting);
  const escrowExpiresSoon=rotating||!!d.escrowExpiresAt&&d.escrowExpiresAt*1000<=now+ESCROW_RENEWAL_WINDOW_MS;
  const renewalPolicy=escrowRenewalPolicy(trade,d,actor);
  const quietRenewalDue=renewalPolicy.quiet&&escrowExpiresSoon;
  const renewalScope=JSON.stringify([state.sessionActor,trade.id,trade.revision,state.recoveryRevision,escrowExpiresSoon]);
  const checkedRenewal=useRef("");
  const renewalIssue=renewalFeedback?.scope===(renewalFeedback?.approval?chatScope:renewalScope)?renewalFeedback:undefined;
  useEffect(()=>{
    if(visible===false||!state.connected){checkedRenewal.current="";return;}
    if(at!==undefined||busy||!role||!quietRenewalDue&&!renewalPolicy.prompt)return;
    if(checkedRenewal.current===renewalScope||renewalIssue?.approval)return;
    void paidRenewal();
  },[visible,at,busy,quietRenewalDue,renewalScope,renewalIssue?.approval,role,actor,state.connected,state.sessionActor,trade.id,trade.revision,trade.state]);
  const headerWaiting = !closed && !busy && !failure && !!role && !agreedTimeElapsed && (
    trade.state === "payment_sent" && role === "buyer" ||
    trade.state === "cancelling" ||
    ["releasing", "withdrawing", "refunding", "adjudicating"].includes(trade.state)
  ) ? waiting : undefined;
  const showActionStatus=visible&&!securing&&!closed&&(!d.dispute||busy)&&
    (savedTake||busy||Boolean(waiting&&!headerWaiting));
  const sentAmount=(trade.state==="matched"||trade.state==="funded")&&role==="buyer"
    ? minorText(trade.fiat_minor,trade.fiat_currency).replace(/(\.\d*?[1-9])0+$|\.0+$/,"$1")
    : undefined;
  const depositTerms = (
    <>
      <dl className="value-list">
        <div>
          <dt>
            <span className="help-label">{terminalOutcome ? "Your locked deposit" : "Your deposit"}<HelpTip label="trade deposit">Your deposit is {percentText(economics.depositBps)}% of {actor===trade.maker?"the original offer maximum":"the amount you accept"}. When the trade completes, you get your deposit back minus your platform fee.</HelpTip></span>
          </dt>
          <dd>{taking&&!quote?"—":`${sats(String(terminalOutcome ? lockedDeposit : deposit))} sats`}</dd>
        </div>
        {saleReserve&&["draft","listed","paused"].includes(trade.state)&&<div><dt>Automatic funding limit</dt><dd>{sats(saleReserve)} sats</dd></div>}
        {rangeOffer&&role&&trade.taker&&!terminalOutcome&&<div><dt>Maker deposit at risk</dt><dd>{sats(String(makerPenalty(trade)))} sats</dd></div>}
        <div>
          <dt>{d.dispute?"Platform dispute fee":trade.state==="cancelling"?"Platform fee if the sale completes":rangeOffer&&["draft","listed","paused"].includes(trade.state)&&role?"Platform fee at the maximum amount":"Platform fee"}</dt>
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
        {d.dispute?"The ruling divides the trade amount and both deposits. It may include a platform dispute fee. There is no separate trade fee.":early?"The trader who cancels or misses a funding deadline pays a penalty. The rest of the deposit returns to that trader. No trading fee applies.":"Cancellation returns only locked funds. No trade fee or penalty applies."}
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
  const awaitingPrincipal=trade.state==="matched"&&!sellerFunded(trade,d);
  const showAmounts = !conversation && !d.dispute && !closed;
  const makerInstructions = d.contractDescription && (
    <section className="contract-description trade-room-instructions" aria-label="Maker’s instructions">
      <h3>Maker’s instructions</h3>
      <p className="contract-description-text">{d.contractDescription}</p>
    </section>
  );
  const paymentWindow = (id:string) => {
    const seconds=d.paymentOptions?.find(option=>option.method===id)?.seconds ?? d.window;
    return seconds ? formatWindow(seconds) : "";
  };
  const fixedMethod=taking && d.paymentMethods.length===1 && selectedMethod===d.paymentMethods[0];
  const buying = ownRole==="buyer";
  const bitcoinLabel = taking ? (buying ? "You receive" : "You give") : (buying ? "You buy" : "You sell");
  const fiatLabel = buying ? (taking ? "You give" : "You pay") : "You receive";
  const bitcoinAmount = (
    <div>
      <span>{terminalOutcome ? "Trade amount" : bitcoinLabel}</span>
      <strong>
        {taking&&!quote?"—":`${estimatedAmount?"≈ ":""}${sats(taking?quote!.principal_sats:trade.principal_sats)}`}
        <small> sats</small>
      </strong>
      {estimatedAmount && <span className="trade-estimate-note">Fixed when someone accepts.</span>}
    </div>
  );
  const fiatAmount = (
    <div>
      <span>{terminalOutcome ? "Agreed payment" : fiatLabel}</span>
      <strong>
        {taking?selectedFiat?fiat(selectedFiat,trade.fiat_currency):"—":fiat(trade.fiat_minor,trade.fiat_currency)}
        <small> {trade.fiat_currency}</small>
      </strong>
    </div>
  );
  const amounts = (
    <section className={`trade-terms ${chatReady || d.dispute ? "is-compact" : ""}${taking ? " offer-exchange" : ""}`} aria-label="Trade amounts and platform fees">
      <div className="trade-principal">
        {taking && buying ? <>{fiatAmount}{bitcoinAmount}</> : <>{bitcoinAmount}{fiatAmount}</>}
      </div>
      <PaymentTerms methods={!d.taker&&!taking?d.paymentMethods:undefined}
        method={d.taker?d.paymentMethod:selectedMethod} premiumBps={d.premiumBps} explain={taking}
        windowLabel={fixedMethod?paymentWindow(selectedMethod):undefined}/>
      {!securing && !closed && !["draft", "listed", "paused", "matched"].includes(trade.state) ? (
        <Disclosure title="Deposits and platform fees">{depositTerms}</Disclosure>
      ) : (
        depositTerms
      )}
      {showAmounts && makerInstructions}
    </section>
  );
  const canOpenDispute = !!role && !closed && ["matched","funded","payment_sent","cancelling"].includes(trade.state) && d.makerBondPaired && d.locks.length===2 && !d.outcome;
  const disputeUnlocked=disputeWindowOpen(d,now);
  const disputeAction = canOpenDispute && (
    <Button variant="quiet" disabled={busy || pendingFunding || !state.connected || !disputeUnlocked} onClick={() => ask("dispute")}>
      {disputeUnlocked?"Open dispute":d.fundingDeadline?`Dispute available at ${new Date(d.fundingDeadline*1000).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}`:"Dispute unavailable"}
    </Button>
  );
  function reviewFundingClosure(){
    if(!closurePlan||!role)return;
    feedbackCue("selection");
    setDefaultReview(captureTradeReview(trade,actor,state.sessionActor,{action:"cancel_early"},closurePlan));
  }
  const split=defaultReview?makerTimeoutSplit(defaultReview.trade):undefined;
  const reviewedTerms=defaultReview?.terms;
  const unlockAt=reviewedTerms?.latestMatchAt&&reviewedTerms.directFunding
    ?reviewedTerms.latestMatchAt+reviewedTerms.directFunding.fundingWindow:undefined;
  const membershipBlocked=failure?.message===tradeMembershipRequired||workerFailure===tradeMembershipRequired&&!actionError;
  const recoveryAction=<><p>Restore this trade’s saved wallet record to continue.</p>
    <Button onClick={onRecovery}>Open backup &amp; recovery</Button></>;
  const renewalAction=renewalIssue?.message===tradeMembershipRequired ? recoveryAction : <>
    <p>{renewalIssue?.message}</p>
    {!needsRulingConsent&&<Button disabled={busy||!state.connected} onClick={()=>void paidRenewal(undefined,"check")}>Check escrow renewal</Button>}
  </>;
  const renewalNotice=renewalIssue&&!(membershipBlocked&&renewalIssue.message===tradeMembershipRequired)&&(
    renewalIssue.requested||escrowExpiresSoon||trade.state==="adjudicating"
      ? <Notice tone="caution" role="status">{renewalAction}</Notice>
      : <Disclosure title="Escrow renewal">{renewalAction}</Disclosure>
  );
  const helpActions = role && trade.state==="matched" ? (
    <div className="trade-action-help">
      {makerTimeoutAvailable
        ?<Button variant="quiet" disabled={busy||!state.connected} onClick={reviewFundingClosure}>Recover locked funds</Button>
        :<Button variant="quiet" disabled={busy||!state.connected||!canCancelEarly(trade,actor,d)} onClick={()=>ask("cancel_early")}>Cancel trade</Button>}
      {disputeAction}
      {!makerTimeoutAvailable&&<HelpTip label="early cancellation">Before payment is ready, you can cancel once your deposit is confirmed. The penalty is {percentText(economics.slashBps)}% of the matched deposit. The other trader receives {percentText(10000-economics.slashPlatformBps)}% of that penalty and the platform receives {percentText(economics.slashPlatformBps)}%. Review the exact amounts before confirming. Any sale amount you locked is returned. A pending deposit or move must finish first.</HelpTip>}
    </div>
  ) : role && ["funded","payment_sent","cancelling"].includes(trade.state) &&
    (trade.state !== "cancelling" || d.makerBondPaired && d.locks.length === 2) && (
    <Disclosure title={agreedTimeElapsed ? "Resolve this trade" : "More trade options"}>
      <div className="trade-help" role="group" aria-label="Trade resolution options">
        {trade.state !== "cancelling" && (
          <Button variant="quiet" disabled={rotating || busy || pendingFunding || !state.connected} onClick={() => ask("cancel")}>
            Ask to cancel
          </Button>
        )}
        {disputeAction}
      </div>
    </Disclosure>
  );
  const banking=mobileShell&&visible&&role==="buyer"&&trade.state==="funded"&&state.connected&&
    !connectionProblem&&confirmed&&chatReady&&!chatError&&!rotating&&!agreedTimeElapsed&&
    !!d.paymentReadyAt&&!!d.deadline&&!d.paymentReport&&!d.outcome&&!d.cancellation&&!d.dispute;
  const {copied,copyDetail}=useBankingReturn(visible&&role&&!closed?state.accountID:undefined,trade,messageList,atBottom,chatReady);
  const chat = conversation && (
        <section key="chat" className="trade-chat-area" aria-label="Chat">
          <header>
            <div>
              <div className="help-label"><h3>Chat</h3><HelpTip label="trade chat">Only you and the other trader can read these messages. In a dispute, you can share the full saved chat with the platform or share no chat.</HelpTip></div>
            </div>
            {banking?<Button variant="quiet" aria-label="Copy payment amount" onClick={()=>void copyDetail("amount",minorText(trade.fiat_minor,trade.fiat_currency))}>
              {fiat(trade.fiat_minor,trade.fiat_currency)} {trade.fiat_currency}
              {copied==="amount"?<Check size={16} aria-hidden="true"/>:<Copy size={16} aria-hidden="true"/>}
            </Button>:<MessageSquare aria-hidden="true" size={18} />}
          </header>
          {copied&&<p className={copied==="failed"?"caption":"sr-only"} role="status">{copied==="failed"?"Couldn’t copy. Try again.":"Copied"}</p>}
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
            {!messages.length && chatReady && role && trade.state!=="matched" && <p className="caption">{emptyTradeChat(trade.state,role,canChat&&!chatReadOnly)}</p>}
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
                    name={message.actor === actor ? false : "short"}
                    tint
                  />
                  {message.actor === actor && <small>You{message.pending ? " · sending" : ""}</small>}
                  {banking&&message.actor!==actor&&<Button variant="quiet" className="copy-detail" aria-label="Copy payment details from message"
                    onClick={()=>void copyDetail(message.id,message.text)}>
                    {copied===message.id?<Check size={15} aria-hidden="true"/>:<Copy size={15} aria-hidden="true"/>}
                  </Button>}
                </div>
                <p onCopy={banking?event=>{
                  const selection=window.getSelection();
                  if(!selection||selection.isCollapsed||!event.currentTarget.contains(selection.anchorNode)||!event.currentTarget.contains(selection.focusNode))return;
                  event.preventDefault();
                  void copyDetail(message.id,selection.toString());
                }:undefined}>{message.text}</p>
              </div>
            ))}
          </div>
          {chatError && <Notice tone="danger">{chatError}</Notice>}
          {!canChat ? null : chatReadOnly ? <p className="caption" role="status">Chat is read-only. {trade.state==="cancelling"
            ?"The cancellation request is still open."
            :trade.state==="payment_sent"?"The payment report is still on record.":"You can still report a payment already sent or get help."}</p> : <form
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
                  disabled={!chatReady&&!history.loaded}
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
  if(actor===trade.maker && (makerTimeout || fundingWindowClosed && trade.taker && fundingClosurePlan(trade,trade.taker,now,d))){
    const settled=early?.penalty?.observed || trade.state==="refunded";
    return <section className="trade-actions"><div className="receipt">
      <h3>The funding window ended</h3>
      <p>You missed the deadline to secure the trade.</p>
      <dl className="value-list"><div><dt>{settled?"Deposit forfeited":"Deposit subject to penalty"}</dt><dd>{sats(String(makerPenalty(trade)))} sats</dd></div></dl>
      <Button variant="quiet" onClick={onWallet}>Open wallet</Button>
    </div></section>;
  }
  if(d.rollover)return <section role="status"><h2>Renewing offer…</h2></section>;
  if (!role && trade.state==="completed") {
    return <Empty title="This offer is no longer available">Return to Market to choose another offer.</Empty>;
  }
  const selfPortrait = (
    <div className="trade-persona is-own">
      <span>{role?`You · ${role}`:"You · reviewing offer"}</span>
      <Persona
        publicKey={actor || trade.maker}
        preview={!role}
        appearance={role ? ownPerson?.appearance : candidateAppearance}
        facing={shownPeer ? "right" : undefined}
        mood={closed || trade.state==="listed" && !!role ? "serene" : myTurn ? "attentive" : "curious"}
        tint
      />
    </div>
  );
  const completedAt = trade.state==="completed" && trade.event_at ? new Date(trade.event_at) : undefined;
  return (
    <>
      {!!helpActions && !d.dispute && !closed && !!d.followUpAt && now>=d.followUpAt*1000 && <Notice tone="caution">If payment is still unresolved, use the trade options to get help.</Notice>}
      <header className={`trade-introduction ${conversation ? "is-conversation" : ""}`}>
        {!conversation && !exceptional && !expiredOffer(trade,now,d) && !closed && !taking && (
          <ol className="progress-rail" aria-label="Trade progress">
            {["Offer", "Public", "Match", "Pay", "Finish"].map((label, i) => (
              <li
                key={label}
                className={
                  i < stage ? "is-done" : i === stage ? "is-current" : ""
                }
                aria-current={i === stage ? "step" : undefined}
              >
                {i < stage && <span className="sr-only">Complete </span>}
                {label}
              </li>
            ))}
          </ol>
        )}
        {shownPeer ? (
          <TradeExchange state={trade.state} disputed={!!d.dispute} reported={!!d.paymentReport}
            buyer={ownRole==="buyer"} visible={visible}>
            {selfPortrait}
            <div className="trade-persona" ref={peerPortrait}>
              <span>{ownRole==="buyer" ? "Seller" : "Buyer"}</span>
              <Persona publicKey={shownPeer.actor} appearance={shownPeer.appearance} facing="left"
                mood={closed ? "serene" : myTurn ? "curious" : "attentive"} tint/>
            </div>
          </TradeExchange>
        ) : (
          <div className={`trade-personas ${waitingForMatch ? "is-waiting" : "is-single"}`} role="group" aria-label="You and your trading partner">
            {selfPortrait}
            {waitingForMatch && <p className="trade-taker-waiting" role="status">Waiting for a taker</p>}
          </div>
        )}
        {headerWaiting && <p className="trade-presence trade-status-line" role="status">
          {statusText(headerWaiting)}
        </p>}
        {securing && (trade.state!=="matched" || !d.makerBondPaired || !!verificationIssue) && <TradeProgress id="trade-next-action" className="trade-security-status"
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
        {inactiveDraft(trade,now)?<p role="status">This draft has expired. Create a new offer.</p>
          :retiredDraft&&<p role="status">Ark changed its signing key. Create a new offer.</p>}
        {!role&&!savedTake&&(!available||trade.state==="listed"&&!fundingTermsAvailable)&&<p role="status">This offer is no longer available. Return to the market to choose another.</p>}
        {taking && !(savedTake&&progress.pending) && (
          <>
          {!fixedMethod && <MethodChoices receiving={ownRole==="seller"} methods={d.paymentMethods} selected={selectedMethod}
            onSelect={setSelectedMethod} disabled={busy} timing={paymentWindow}/>}
          {rangeOffer&&<Field label={`Trade amount (${trade.fiat_currency})`} help="The person who accepts this offer chooses one amount within this range." hint={`Choose ${fiat(liveRange?.minimum??d.minimumFiat,trade.fiat_currency)}–${fiat(liveRange?.maximum??trade.maximum_fiat_minor!,trade.fiat_currency)} ${trade.fiat_currency}.`}><input inputMode="decimal" value={enteredAmount} onChange={event=>setSelectedAmount(event.target.value)} disabled={busy} /></Field>}
          <div className="offer-rate"><div>{rateLoading?<span role="status">Getting the current rate…</span>:rateError?<span>{rateError}</span>:marketRate?<><strong>1 BTC = {Number(adjustedRate(marketRate,d.premiumBps)).toLocaleString("en-US",{maximumFractionDigits:8})} {trade.fiat_currency}</strong><small>{premiumLabel(d.premiumBps)} · rate set when you accept</small></>:null}</div><Button variant="quiet" disabled={rateLoading||busy} onClick={()=>setRateTick(n=>n+1)}>{rateError?"Try rate again":"Update rate"}</Button></div>
          {taking&&rangeOffer&&quote&&<p className="caption">Maker deposit at risk: {sats(String(makerPenalty(quote)))} sats</p>}
          {selectionError&&!rateLoading&&<Notice tone="caution">{selectionError}</Notice>}
          {!needsFunds&&<Button
            variant="primary"
            disabled={busy || rateLoading || !!rateError || !actor || !selectedMethod || !!selectionError}
            onClick={() => ask("match")}
          >
            {takeAmount===undefined?"Accept offer":`Lock ${sats(String(takeAmount))} sats and accept offer`}
          </Button>}
          </>
        )}
        {["listed","paused"].includes(trade.state)&&actor===trade.maker && (
          <div className="trade-offer-controls">
          {trade.state==="paused" && !d.publicUntil && <p role="status">Offer wasn't published. Your deposit is still locked because its lifetime could not cover the offer. Close the offer to return your deposit.</p>}
          {retiredOffer&&<p role="status">Ark changed its signing key. Request your deposit back before creating a new offer.</p>}
          <OfferAvailabilityControls trade={trade} availability={availability} at={now}/>
          <div className="trade-action-help">
            <Button
              disabled={busy||availability.state(trade.id)?.pending||availability.state(trade.id)?.unknown}
              onClick={withdrawOffer}
            >
              {expiredOffer(trade,now,d)?"Withdraw now":"Close offer"}
            </Button>
            {!retiredOffer&&expiredOffer(trade,now,d)&&<Button disabled={busy} onClick={()=>void reviewReturnedOffer()}>Renew offer</Button>}
            <HelpTip label="closing your offer">You can close this unmatched offer and return your full {sats(trade.maker_bond_sats)}-sat deposit. No fee or penalty.</HelpTip>
          </div>
          </div>
        )}
        {needsFunds&&!publishIssue&&<div className="form-stack">
          <p role="status">You need {sats(String(shortfall))} more sats {taking?"to accept this offer":trade.state==="draft"?"to publish this offer":"to secure this trade"}.</p>
          {fundButton}
        </div>}
        {needsFunding && !state.connected &&
          <TradeProgress message="Checking your available funds…" label="Checking available funds" working={!busy}/>}
        {needsFunding && !needsFunds && !fundingWindowClosed && !inactiveDraft(trade,now) && !publishIssue && (
          <Button
            variant="primary"
            disabled={busy || checking || verifyingSecurity || ownFundingPending || !state.connected}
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
        {quietRenewalDue&&role&&currentRenewal&&
          <Button disabled={busy||!state.connected} onClick={()=>setShowRenewalReview(true)}>Review escrow renewal fee</Button>}
        {!d.dispute&&renewalNotice}
        {sellerCanRelease && (
          <Button
            variant="primary"
            disabled={rotating || busy || !state.connected}
            onClick={() => ask("release")}
          >
            Release Bitcoin
          </Button>
        )}
        {trade.state === "cancelling" && role && (cancellationRequester ? (
          <Button disabled={busy} onClick={() => void run("retract")}>Withdraw my request</Button>
        ) : (
          <>
            <Button disabled={rotating || busy} onClick={() => ask("refund")}>Agree to cancel and return funds</Button>
            <Button disabled={busy} onClick={() => void run("decline")}>Decline and continue trade</Button>
          </>
        ))}
        {trade.state === "completed" && (
          <div className="receipt exchange-receipt" role="status">
            <h3>{statusText(role==="buyer"?"Bitcoin received.":"Trade complete.")}</h3>
            <strong className="receipt-principal">{role==="buyer"?"+":"−"}{sats(trade.principal_sats)} <small>sats</small></strong>
            <p>{role==="buyer" ? "Your Bitcoin is ready to spend." : "The buyer received the Bitcoin."} Your fee came out of the deposit.</p>
            <dl className="value-list">
              <div><dt>Agreed payment</dt><dd>{fiat(trade.fiat_minor,trade.fiat_currency)} {trade.fiat_currency}</dd></div>
              <div><dt>Payment method</dt><dd>{paymentMethod(d.paymentMethod)?.name ?? d.paymentMethod}</dd></div>
              <div><dt>Premium</dt><dd>{premiumPercent(d.premiumBps??0)}</dd></div>
              <div><dt>Platform fee</dt><dd>{sats(String(myFee))} sats</dd></div>
              <div><dt>Deposit returned after fee</dt><dd>{sats(String(deposit - myFee))} sats</dd></div>
              {completedAt && Number.isFinite(completedAt.getTime()) &&
                <div><dt>Completed</dt><dd><time dateTime={completedAt.toISOString()}>{completedAt.toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"})}</time></dd></div>}
            </dl>
            <Button variant="primary" onClick={onWallet}>Open wallet</Button>
          </div>
        )}
        {trade.state === "withdrawn" && (
          <div className="receipt" role="status">
            <Check aria-hidden="true" />
            <h3>{statusText("Offer withdrawn.")}</h3>
            {!retiredOffer&&actor===trade.maker&&d.publicUntil&&now>=d.publicUntil*1000&&<Button disabled={busy} onClick={()=>void reviewReturnedOffer()}>Renew offer</Button>}
            {renewOfferQuote&&currentOfferReview(renewOfferQuote.trade,renewOfferQuote.session)&&<Dialog open title="Renew offer" onClose={()=>setRenewOfferQuote(undefined)}>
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
        {makerTimeout&&role&&earlyReturn&&(
          <div className="receipt" role="status">
            <h3>{earlyReturn.openingObserved?"Your funds have returned":"Returning your funds"}</h3>
            <dl className="value-list">
              <div><dt>{earlyReturn.openingObserved?"Returned to you":"Return pending"}</dt><dd>{sats(String(earlyReturn.ownReturn))} sats</dd></div>
              <div><dt>{early.penalty?.observed?"Compensation received":"Compensation pending"}</dt><dd>{sats(String(peerCompensation))} sats</dd></div>
            </dl>
            {!early.penalty?.observed&&<p>The maker missed the funding deadline. Your share of their deposit will appear in Activity once confirmed.</p>}
            <Button variant="quiet" onClick={onWallet}>Open wallet</Button>
          </div>
        )}
        {!makerTimeout&&early&&trade.state==="refunding"&&role&&<div className="receipt">
          <h3>Trade cancelled before payment was ready.</h3>
          <p>{cancelledByMe?`Your ${sats(String(cancelBond))}-sat penalty pays ${sats(String(peerCompensation))} sats to the other trader and ${sats(String(penaltyFee))} sats to the platform.`:earlyReturn?.openingObserved?`The other trader cancelled. Your ${sats(String(peerCompensation))}-sat compensation is confirmed.`:`The other trader cancelled. Your compensation is ${sats(String(peerCompensation))} sats, once their cancellation payment completes.`}</p>
          {earlyLeg?.observed?<p className="trade-status-line" role="status">
            {verifiedMilestone(cancelledByMe?"Your cancellation payment is confirmed.":"Your funds have returned.")}
            {statusText("The other trader can collect their own funds independently.")}
          </p>:!earlyLeg&&earlyReturn&&earlyReturn.ownReturn>0n?<Button variant="primary" disabled={busy||!state.connected} onClick={()=>ask("return_cancelled")}>Return my {sats(String(earlyReturn.ownReturn))} sats</Button>:!earlyLeg?<p>You have no locked contribution to return.</p>:null}
          <Button variant="quiet" onClick={onWallet}>Open wallet</Button>
        </div>}
        {!makerTimeout&&trade.state === "refunded" && (
          <div className="receipt" role="status">
            <Check aria-hidden="true" />
            <h3>{statusText("Trade cancelled.")}</h3>
            <p>{early?"Both returns are confirmed. Only the cancelling trader paid a penalty.":"Each trader received their locked funds back."}</p>
            <dl className="value-list">
              <div>
                <dt>Returned to you</dt>
                <dd>{sats(String(earlyReturn?.observedAmount??refundToMe))} sats</dd>
              </div>
            </dl>
            {early&&<p>{cancelledByMe?`Deposit paid as penalty: ${sats(String(cancelBond))} sats.`:`Compensation received: ${sats(String(peerCompensation))} sats.`}</p>}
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
        {!closed&&membershipBlocked&&<Notice tone="caution" role="status">{recoveryAction}</Notice>}
        {!closed && failure && !membershipBlocked && (
          <div ref={publishIssue||publishWaiting?publishFeedback:undefined} tabIndex={publishIssue||publishWaiting?-1:undefined}>
          <Notice
            tone={actionError && !checking && !publishIssue ? "danger" : "caution"}
            role={actionError && !checking ? "alert" : "status"}
          >
            <p>{suggestion
              ? suggestion.paymentOptions ? `Your deposit can cover ${suggestion.paymentOptions.map(o=>`${paymentMethod(o.method)?.name} for ${formatWindow(o.seconds)}`).join(", ")} with a ${offerDuration(suggestion.publicDuration,true)} listing.` : `List for ${offerDuration(suggestion.publicDuration)} instead? You can keep the full chat time.`
              : publishWaiting&&!(failure instanceof WalletPaymentPending)?"Waiting for wallet confirmation…":actionError||checking||reconcilePairing ? failure.message : workerFailure??"Arket couldn’t check this trade’s progress."}</p>
            {publishIssue?.kind==="recovery"?<Button onClick={onRecovery}>Open backup &amp; recovery</Button>
            :publishIssue?.kind==="timing"? editTiming&&<>
              {suggestion&&<Button variant="primary" disabled={busy} onClick={()=>onEditOfferTiming(trade,suggestion)}>
                {suggestion.paymentOptions?"Review shorter payment window":`Review ${offerDuration(suggestion.publicDuration,true)} listing`}
              </Button>}
              <Button disabled={busy} onClick={()=>onEditOfferTiming(trade)}>Edit timing</Button>
              {!suggestion&&<Button onClick={onWallet}>Open wallet</Button>}
            </>:publishIssue?.kind==="balance"?<>
              {needsFunds?fundButton:<Button onClick={onWallet}>Open wallet</Button>}
              {!needsFunds&&<Button disabled={busy||!state.connected} onClick={()=>ask("publish")}>Try again</Button>}
            </>:
            publishIssue?.kind==="wallet"?<Button disabled={busy||!state.connected} onClick={()=>ask("publish")}>Try again</Button>:
            failure instanceof WalletPaymentPending || progress?.blocked==="wallet-payment" ? <Button onClick={onWallet}>Check wallet payment</Button> : !continueTake && (actionError||checking||reconcilePairing) && !needsRulingConsent && (
              <Button
                disabled={busy}
                onClick={() => retryEarly?ask(retryEarly):retryAcceptance?ask("match"):
                  retryFunding?ask(retryFunding):void run("sync")
                }
              >
                {retryEarly?retryEarly==="cancel_early"?"Review cancellation again":"Review return again":retryAcceptance ? "Try accepting again"
                  : retryFunding==="publish" ? "Review publishing again" : retryFunding ? "Review funding again" : "Check progress"}
              </Button>
            )}
          </Notice>
          </div>
        )}
        {helpActions}
      </section>
      {["disputed", "adjudicating"].includes(trade.state) && role && (
        <section className="dispute-evidence" aria-label="Dispute">
          {!d.ruling&&!evidenceSubmitted&&!d.priorRuling&&<div className="dispute-opener">
            <h3>{disputeOpener === actor ? "You opened this dispute" : `The ${disputeOpenerRole ?? "other trader"} asked for arbitration`}</h3>
            <p>The chat with the other trader is frozen. Funds stay in escrow during review.</p>
            {d.statementDeadline&&<StatementDeadline end={d.statementDeadline} now={now} urgent>
              {statementExpired?<p>The 24-hour window has closed. The arbiter can rule without your statement. You risk losing the settlement.</p>:
                <><p>Each trader has 24 hours from the start of the dispute. Submit your statement by the deadline or you risk losing the settlement.</p>
                <Button variant="quiet" onClick={()=>statementField.current?.focus()}>Write your statement <ArrowDown aria-hidden="true" size={16}/></Button></>}
            </StatementDeadline>}
          </div>}
          {currentRenewal&&!showRenewalReview&&!needsRulingConsent&&
            <Button disabled={busy} onClick={()=>setShowRenewalReview(true)}>Review required escrow renewal</Button>}
          {renewalNotice}
          {d.dispute&&<ArbiterChat key={`${state.sessionActor}:${actor}:${trade.id}:${d.dispute.command.command_id}`}
            active={visible} reply={caseReply} closed={trade.state!=="disputed"||!!d.ruling||!!d.priorRuling}
            exchange={(after,message)=>wallet.caseChat(trade,after,message)}/>}
          {!d.ruling ? (
            d.priorRuling ? <p>The award is saved. The platform will prepare the payment using the renewed escrow.</p> : evidenceSubmitted ? (
              <div className="dispute-review-gate" role="status">
                <Check aria-hidden="true" />
                <p className="context-label">Statement received</p>
                <h3>The platform is reviewing the case</h3>
                <p>
                  Your funds stay in escrow. The ruling will appear here.
                </p>
                <p className="caption">
                  {submittedDisclosure === "all"
                    ? "You shared the full chat saved when the dispute opened."
                    : "You shared no chat messages."}
                  {Object.keys(d.evidence ?? {}).length > 1
                    ? " Both statements have arrived."
                    : statementExpired?" The other trader’s time to submit has ended.":" Waiting for their statement."}
                </p>
                {d.statementDeadline&&!statementExpired&&Object.keys(d.evidence??{}).length<2&&
                  <StatementDeadline end={d.statementDeadline} now={now}><p>The arbiter can rule once both statements arrive or the 24 hours end.</p></StatementDeadline>}
              </div>
            ) : statementExpired ? (
              statement&&<Disclosure title="Your unsent statement"><p dir="auto">{statement}</p></Disclosure>
            ) : (
              <div className="dispute-statement">
                <Field label="Statement for the platform" hint="Include the amount, timing and what went wrong. You can send this only once.">
                  <textarea
                    ref={statementField}
                    maxLength={4000}
                    rows={4}
                    value={statement}
                    onChange={(event) => setStatement(event.target.value)}
                  />
                </Field>
                <fieldset className="evidence-choice">
                  <legend>Include the frozen trade chat in your statement?</legend>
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
                        Include every message saved when the dispute opened.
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
                      <small>Send only your statement and trade records.</small>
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
              {!rulingUsesBitcoin(trade,d)&&!rulingConsent(trade,actor,d)&&<p>
                {rulingSigner(trade,role,d)?"You can approve this payment with the platform. The other trader's signature is not required.":trade.state==="adjudicating"?"The other trader approved the ruling. No signature is needed from you.":`No signature is needed from you. The ${requiredRulingExecutor(trade,d)??d.approvers} can approve the payment with the platform.`}
              </p>}
              {rulingSigner(trade, role) ? (
                !rulingConsent(trade, actor) ? (
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => void paidRenewal(undefined,"ruling")}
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
      {trade.state==="resolved"&&role&&d.dispute&&<div className="dispute-evidence">
        <ArbiterChat key={`${actor}:${trade.id}`} active={visible} closed exchange={after=>wallet.caseChat(trade,after)}/>
      </div>}
      {(conversation || d.dispute) && amounts}
      {!conversation && chatView && !chatReady && chatError && !securing && !membershipBlocked && <Notice tone="caution" role="status">{chatError}</Notice>}
      {active && role && !chatReady && !chatError && !d.dispute && trade.state !== "funded" &&
        <TradeProgress message="Loading the signed conversation…" label="Loading chat" working={!busy}/>}

      {showRenewalReview&&currentRenewal&&renewalFeeReview&&
        <Dialog open onClose={()=>{if(!busy)setShowRenewalReview(false);}} title={renewalFeeReview.fee?"Pay the escrow renewal fee?":"Renew the current escrow?"}
          footer={<Button variant="primary" disabled={busy}
            onClick={()=>void paidRenewal(renewalFeeReview)}>{renewalFeeReview.fee?`Pay ${sats(String(renewalFeeReview.fee))} sats`:"Renew escrow"}</Button>}>
          <p>{renewalFeeReview.fee?"Ark takes the fee from your wallet.":"The current escrow needs a new signature to renew for free."} The principal and both deposits stay in escrow at their full amounts.</p>
          <dl className="value-list">
            <div><dt>Ark renewal fee</dt><dd>{sats(String(renewalFeeReview.fee))} sats</dd></div>
            {!!renewalFeeReview.fee&&<div><dt>Change to your wallet</dt><dd>{sats(String(renewalFeeReview.change))} sats</dd></div>}
          </dl>
        </Dialog>}
      {defaultReview&&role&&<Dialog open onClose={()=>setDefaultReview(undefined)} title="Recover your locked funds?"
        footer={<Button variant="primary" disabled={busy||!tradeReviewIsCurrent(defaultReview,trade,actor,state.sessionActor)}
          onClick={()=>{const reviewed=defaultReview;setDefaultReview(undefined);void run("cancel_early",reviewed,true);}}>Return my funds</Button>}>
        <p>The maker missed the funding deadline. Confirm to recover your full contribution.</p>
        <dl className="value-list">
          <div><dt>Your contribution returned</dt><dd>{sats(String(defaultReview.earlyReturn![roleOf(defaultReview.trade,defaultReview.actor)!]))} sats</dd></div>
          {split&&<div><dt>Your share of the maker’s deposit</dt><dd>{sats(String(split.compensation))} sats</dd></div>}
        </dl>
        <p>{unlockAt&&unlockAt*1000>now
          ?<>The maker’s deposit unlocks {timeLeft(unlockAt,now)} (<time dateTime={new Date(unlockAt*1000).toISOString()}>{new Date(unlockAt*1000).toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"})}</time>). </>
          :unlockAt?"The maker’s deposit is already unlocked. ":""}Once the Ark operator confirms the payout, your share appears in your wallet automatically. No further action is needed.</p>
      </Dialog>}
      <Dialog open={!!confirmation} onClose={()=>{if(!busy)setConfirmation(undefined);}}
        focusSelector={instructionsReview?"[data-dialog-heading]":undefined}
        title={reviewedSecure?"Secure trade?":financialReview?`Lock ${sats(String(reviewedAmount))} sats`:
          confirmation?.action==="paid"?"Confirm you sent the payment?":confirmation?.action==="cancel_early"?(reviewedCompensation+(reviewedEarlyReturn?.coordinator??0n)===confirmation.lockedDeposit?"Cancel and forfeit your deposit?":"Cancel and pay a penalty?"):confirmation?.action==="return_cancelled"?"Return your locked funds?":confirmation?.action==="cancel"?"Request cancellation?":confirmation?.action==="refund"?"Agree to cancellation?":
          confirmation?.action==="accept_ruling"?"Approve dispute payment?":confirmation?.action==="release"?"Release Bitcoin?":confirmation?.action==="dispute"?"Open a dispute?":"Close this offer?"}
        footer={<div className="signing-review-actions">
          {priceChanged?<Button variant="primary" disabled={busy||rateLoading||reviewChanged||!offerAvailable}
            onClick={()=>{if(!marketRate||rateError)refreshMatchPrice();else if(quote)ask("match");else setConfirmation(undefined);}}>
            {rateLoading?"Updating price…":rateError?"Retry price update":"Review current price"}
          </Button>:financialReview&&!reviewChanged&&needsFunds?fundButton:<Button variant="primary" disabled={busy||reviewChanged||!instructionsAccepted||confirmation?.action==="match"&&!offerAvailable||!!financialReview&&(!state.connected||(confirmation?.action==="match"?reviewedAmount:walletNeeded)>BigInt(state.availableSats??"0"))}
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
          {confirmation&&confirmation.action!=="paid"&&<TradeSigningReview trade={confirmation.trade} action={confirmation.action} actor={confirmation.actor} appearance={confirmation.action==="match"?confirmation.choice.appearance:undefined}/>}
          {financialReview?<>
            {financialReview.action==="publish"&&saleReserve&&<p>Your unlocked wallet can fund up to {sats(saleReserve)} sats for this listing only. You approve any increase and confirm payment before release.</p>}
            {reviewedSecure&&<p>Combine your existing {sats(String(financialReview.lockedDeposit))}-sat deposit and {sats(String(reviewedAmount))} sats from your wallet in one escrow output.</p>}
            {financialReview.action==="match"&&financialReview.trade.maker_role==="buyer"&&<p>This locks {sats(financialReview.trade.principal_sats)} sats for the sale and a {sats(financialReview.trade.taker_bond_sats)}-sat deposit in one escrow output.</p>}
            {financialReview.action==="match"&&(
              <PersonaChoice appearance={financialReview.choice.appearance} disabled={busy||!!actionError} onChange={appearance=>{
                setCandidateAppearance(appearance);
                setConfirmation(review=>review?.action==="match"?{...review,choice:{...review.choice,appearance}}:review);
              }}/>
            )}

            {(financialReview.action==="match"?financialReview.trade.maker_role==="seller":roleOf(financialReview.trade,financialReview.actor)==="buyer")&&<p>When payment opens, your wallet authorizes one free escrow renewal, even while you’re offline.</p>}
            {financialReview.action==="match"&&<div>
                <p>Payment window · {formatWindow(reviewedOption?.seconds??0)}<br/>Once escrow is ready, the buyer must send payment and the seller must confirm receipt within this time frame.
                  {reviewedOption?.chatSeconds&&reviewedOption.chatSeconds!==reviewedOption.seconds&&` Chat closes after ${formatWindow(reviewedOption.chatSeconds)}.`}
                </p>
            </div>}
            <Disclosure title="Trade terms">
              <p>Either unlocked wallet can approve a free escrow renewal automatically. Once approved, it can finish while both traders are offline. You review any fee before paying it.</p>
              {financialReview.trade.economics&&<p>Deposit · {percentText(reviewedEconomics.depositBps)}%. If you cancel early{financialReview.action!=="match"?" or miss the funding deadline":""}, the penalty is {percentText(reviewedEconomics.slashBps)}% of your matched deposit. The other trader receives {percentText(10000-reviewedEconomics.slashPlatformBps)}% of the penalty and the platform receives {percentText(reviewedEconomics.slashPlatformBps)}%.</p>}
              {financialReview.trade.state==="draft"&&<p>{fiat(financialReview.terms.minimumFiat,financialReview.trade.fiat_currency)}{financialReview.terms.minimumFiat!==financialReview.trade.maximum_fiat_minor?`–${fiat(financialReview.trade.maximum_fiat_minor!,financialReview.trade.fiat_currency)}`:""} {financialReview.trade.fiat_currency} · {paymentMethod(financialReview.terms.paymentMethod)?.name}</p>}
              {financialReview.action==="match"&&<PaymentTerms method={financialReview.choice.method} premiumBps={financialReview.terms.premiumBps}/>}
              <dl className="value-list">
                {financialReview.action==="match"&&<><div><dt>Trade amount</dt><dd>{sats(financialReview.trade.principal_sats)} sats</dd></div><div><dt>Payment</dt><dd>{fiat(financialReview.trade.fiat_minor,financialReview.trade.fiat_currency)} {financialReview.trade.fiat_currency}</dd></div></>}
                {financialReview.action!=="match"&&financialReview.terms.directFunding&&<div><dt>Funding window after match</dt><dd>{formatWindow(financialReview.terms.directFunding.fundingWindow)}</dd></div>}
                <div><dt>{financialReview.trade.state==="draft"&&financialReview.terms.minimumFiat!==financialReview.trade.maximum_fiat_minor?`Platform fee at maximum · ${percentText(reviewedEconomics.makerFeeBps)}%`:financialReview.trade.economics?`Platform fee · ${percentText(financialReview.actor===financialReview.trade.maker?reviewedEconomics.makerFeeBps:reviewedEconomics.takerFeeBps)}%`:"Platform fee"}</dt><dd>{financialReview.estimatedFee?"≈ ":""}{sats(String(financialReview.fee))} sats</dd></div>
              </dl>
              {financialReview.action==="match"&&<>

                {financialReview.terms.acceptedRate&&<p>Rate on acceptance: 1 BTC = {Number(adjustedRate(financialReview.terms.acceptedRate,financialReview.terms.premiumBps)).toLocaleString("en-US",{maximumFractionDigits:8})} {financialReview.trade.fiat_currency} · {premiumLabel(financialReview.terms.premiumBps)} · {new Date(financialReview.terms.acceptedRate.as_of).toLocaleTimeString()}.</p>}
                <p>Your wallet locks this contribution before matching. You can recover it in full if another take wins or the maker does not secure the trade in time.</p>
              </>}
              {financialReview.trade.state==="draft"&&!saleReserve&&roleOf(financialReview.trade,financialReview.actor)==="seller"&&<p>Keep about {sats(financialReview.trade.principal_sats)} sats available to fund the sale when someone accepts.</p>}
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
          </>:confirmation?.action==="dispute"?
            <ul className="dialog-consequences">
              <li>Each trader has 24 hours from opening to send one statement. Miss the deadline and you risk losing the settlement.</li>
              <li>The trade chat freezes. You can share all of it or none. Private messages with the arbiter do not count as your statement.</li>
              <li>You authorize one free escrow renewal, even while offline.</li>
              <li>Arket sets both payouts and its dispute fee from escrow. Neither trader is guaranteed a payout. No separate trade fee applies.</li>
            </ul>
          :confirmation?.action==="paid"?<>
            <p>Confirm you sent {fiat(confirmation.trade.fiat_minor,confirmation.trade.fiat_currency)} {confirmation.trade.fiat_currency} to the seller via {paymentMethod(confirmation.terms.paymentMethod)?.name??confirmation.terms.paymentMethod}. The Bitcoin stays in escrow until release.</p>
            {confirmation.buyerPayout!==undefined&&<dl className="value-list">
              <div><dt>You receive with your deposit after fees</dt><dd>{sats(String(confirmation.buyerPayout))} sats</dd></div>
              <div><dt>Your fee from the deposit</dt><dd>{sats(String(confirmation.fee))} sats</dd></div>
            </dl>}
            <p>You authorize the seller and Arket’s arbitrator to release the same payout after escrow renewal without you signing again. The amounts and destinations stay fixed.</p>
          </>:confirmation?.action==="withdraw"?<p>Close this offer and return your locked deposit. No fee.</p>
          :confirmation?.action==="cancel"?<p>If you both agree, each trader gets their locked funds back without a fee or penalty. {confirmation.trade.state==="payment_sent"&&"The buyer reported payment. Don’t cancel while a transfer is pending. "}{!chatReadOnly&&"You can keep using chat."}</p>
          :confirmation?.action==="release"?<>
            <p>Only release Bitcoin after you’ve received {fiat(confirmation.trade.fiat_minor,confirmation.trade.fiat_currency)} {confirmation.trade.fiat_currency} via {paymentMethod(confirmation.terms.paymentMethod)?.name??confirmation.terms.paymentMethod}.</p>
            {confirmation.terms.readinessProof&&!confirmation.terms.payout&&confirmation.terms.paymentReport&&<p>Escrow renewed. The buyer approved these amounts and destinations when reporting payment. Arket’s arbitrator co-signs with you and the Ark provider.</p>}
          </>
          :confirmation?.action==="refund"?<p>Return each trader’s locked funds without a fee or penalty. Agree only if no payment is owed.</p>:null}
          {reviewChanged&&<Notice tone="caution">This trade changed. Close this review and check the updated terms.</Notice>}

        </div>
      </Dialog>
    </>
  );
}
