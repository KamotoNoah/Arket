import {currentFunding,fundingNeed,fundingStep,type FundingRequest} from "./funding-request";
import {PersonaChoice} from "./PersonaChoice";
import {CHAIN} from "../deployment";
import {diagnosticStage} from "../diagnostics/tap";
import {captureTradeReview,fundingReviewState,isFundingAction,reviewAfterRenewalApproval,tradeReviewIsCurrent,type TradeReview} from "./signing";
import {formatWindow,timeLeft,useNow,useProgressDelay} from "../ui/time";
import {fiat,satsForFiat,quotedOfferRange,currencyMinor,minorText,paymentMethod,expiredOffer,premiumLabel,premiumPercent,exchangeRateLabel,type ExchangeRate,type OfferTerms} from "./catalog";
import type {marketRates} from "./client";
import {takeRateUsable,verifyRate} from "./rates";
import {useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,type ComponentProps,type ReactNode} from "react";
import type { WalletState } from "../wallet/types";
import { FinancialPending, PublishRefusal, WalletPaymentPending } from "../wallet/types";
import {
  details,escrowRenewalPolicy,tradeMembershipRequired,
  contributionTotal,
  fundingContributions,
  canCancelEarly,
  makerPenalty,disputeWindowOpen,canCloseMakerTimeout,earlyReturnSummary,
  roleOf,
  rulingSigner,
  requiredRulingExecutor,
  rulingConsent,
  rulingUsesBitcoin,
  selectTradeAmount,
  validateTradePolicy,
  type TradeDetails,
} from "./model";
import {ESCROW_RENEWAL_WINDOW_MS,rotationTarget,sameReviewTerms,sellerFunded} from "./lifecycle";
import { sats, type Trade } from "../protocol";
import { Persona } from "../ui/Persona";
import { freshPersonaAppearance } from "../ui/animals/identity.mjs";
import { closedTrade,agreedTimePassed,emptyTradeChat,fundingWaiting,estimatedTrade,tradePeople,tradeRoomStatus } from "./view";
import {chatDeadline} from "./payment-timing";
import {DeadlineChip,TradeNavigation,TradeWorking,type RoomNavigation} from "./TradeNavigation";
import { Button, Dialog, Disclosure, Empty, Field, HelpTip, Notice } from "../ui/controls";
import { Check, Copy, Maximize2, Minimize2 } from "lucide-react";
import {appVisible,mobileShell} from "../installed";
import {TradeExchange} from "./TradeExchange";
import {ArbiterChat} from "./CaseChat";
import {StatementDeadline} from "./StatementDeadline";
import {chatScope,tradeChats,type ChatWallet} from "./trade-chat";
import {useTradeSync} from "./useTradeSync";
import {useBankingReturn} from "./useBankingReturn";
import { feedbackCue, feedbackHaptic } from "../ui/feedback";
import {DisputePayouts} from "./DisputeAllocation";
import {depositSats,allocateContributions,DEFAULT_ECONOMICS,percentText,saleReserveIssue} from "./terms";
import {OfferAvailabilityControls,type OfferAvailability} from "./TradeLists";
import {TradeSigningReview} from "./SigningReview";
import {PaymentTerms,MethodChoices} from "./PaymentMethod";

export type TradeRoomActions = ChatWallet & Pick<typeof import("../wallet/client").wallet,
  "tradeIdentity" | "prepareTrade" | "prepareMarketplace" | "tradeAction" | "escrowRenewal" | "caseChat" | "tradeEvidence" | "bitcoinDispute">;

function offerDuration(seconds:number,adjective=false){
  const [value,unit]=seconds%86400===0?[seconds/86400,"day"]:seconds%3600===0?[seconds/3600,"hour"]:[seconds/60,"minute"];
  return adjective?`${value}-${unit}`:`${value} ${unit}${value===1?"":"s"}`;
}

const statusText=(message?:string)=>message&&<span key={message} className="trade-status-transition progress-status-text">{message}</span>;
const verifiedMilestone=(label?:string)=>label&&<span key={label} className="trade-status-milestone progress-status-text"><Check size={15} aria-hidden="true"/>{label}</span>;

function TradeProgress({message,milestone,id,label,working,detail,background=false}:{
  message?:string;
  milestone?:string;
  id?:string;
  label?:string;
  working:boolean;
  detail?:string;
  background?:boolean;
}){
  const delay=useProgressDelay(working,message);
  const hint=delay>=20000
    ? background?"You can leave this trade. Keep Arket open and unlocked for updates.":"Keep Arket open. You don’t need to submit again."
    : delay>=8000
      ? background?"Your wallet will keep checking while Arket is open and unlocked.":"This is taking longer. Keep Arket open while your wallet checks."
      : delay>=2000?detail:undefined;
  return (
    <div className="trade-action-feedback">
      <p id={id} className="trade-next-action trade-progress-copy" role="status">
        {verifiedMilestone(milestone)}
        {statusText(message)}
      </p>
      {delay>=300 && <TradeWorking label={label}/>}
      {hint&&<p className="caption" aria-live="polite">{hint}</p>}
    </div>
  );
}

function StatementReceipt({payload,both,expired}:{payload:string;both:boolean;expired:boolean}){
  let disclosure:unknown;
  try { disclosure=JSON.parse(payload).chatDisclosure; }
  catch { /* Only describe the sharing choice if the saved statement identifies it. */ }
  const timing=both
    ? "Both statements have arrived. The arbiter can now rule."
    : expired
      ? "The arbiter can now rule on the available evidence."
      : "The arbiter can rule once both statements arrive or the 24-hour window ends.";
  return <div className="statement-receipt" role="status">
    <h3><Check size={18} aria-hidden="true"/>Statement received</h3>
    <p>{timing} Manual review can take several days, depending on the case.</p>
    <p className="caption">
      {disclosure==="all"?"Full trade chat shared. ":disclosure==="none"?"No trade chat shared. ":""}
      Your funds stay in escrow.
    </p>
  </div>;
}

export type OfferReviewRequest={trade:Trade;action:"publish"|"withdraw"|"renew"};
export function TradeRoom(props: Omit<ComponentProps<typeof ReadyTradeRoom>,"terms">) {
  const {trade,ownActor}=props;
  const terms=useMemo(()=>{
    try {
      const parsed=details(trade);
      if(!closedTrade(trade,ownActor,parsed))validateTradePolicy(trade,parsed);
      return parsed;
    } catch { return undefined; }
  },[trade,ownActor]);
  if(!terms)return <>{props.navigation&&<TradeNavigation {...props.navigation}/>}<Empty title="Saved trade needs review">
    Its terms don’t meet the current trade rules. Any reserved funds stay reserved while the outcome is unknown.
  </Empty></>;
  return <ReadyTradeRoom {...props} terms={terms}/>;
}

function ReadyTradeRoom({
  wallet,
  readRate,
  trade,
  terms:d,
  navigation,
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
  chats,
  visible=true,
  connectionProblem=false,
  receivedAt,
  confirmed=false,
  availability,
  available=true,
  offerReview,
  at,
  renderBitcoinDispute,
}: {
  wallet: TradeRoomActions;
  readRate: ReturnType<typeof marketRates>;
  trade: Trade;
  terms: TradeDetails;
  navigation?:RoomNavigation;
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
  chats?:ReturnType<typeof tradeChats>;
  visible?:boolean;
  connectionProblem?:boolean;
  receivedAt: number;
  confirmed?:boolean;
  availability:OfferAvailability;
  available?:boolean;
  offerReview?:OfferReviewRequest;
  at?:number;
  renderBitcoinDispute?:(props:ComponentProps<typeof import("../wallet/BitcoinDispute").BitcoinDispute>)=>ReactNode;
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
  const actor = ownActor ?? "";
  const isParticipant=!!ownActor&&(ownActor===trade.maker||ownActor===trade.taker);
  const submittedStatement = d.evidence?.[actor];
  const statementExpired = !d.statementDeadline || now>=d.statementDeadline*1000;
  const [renewalFeeReview,setRenewalFeeReview]=useState<{id:string;fee:number;change:number;trade:Trade;actor:string;session?:string}>();
  const currentRenewal=renewalFeeReview&&renewalFeeReview.actor===actor&&renewalFeeReview.session===state.sessionActor&&
    sameReviewTerms(renewalFeeReview.trade,trade);
  const [openedBitcoin,setOpenedBitcoin]=useState<string>();
  const [showRenewalReview,setShowRenewalReview]=useState(false);
  const [renewalFeedback,setRenewalFeedback]=useState<{scope:string;message:string;requested:boolean;approval:boolean}>();
  const [working, setWorking] = useState("");
  // A peer's verified payment report can overtake our wallet's last pairing
  // reply. Don't let that earlier step cover the next review.
  const feedback=state.tradeFeedback?.[trade.id];
  const progress=feedback?.phase==="matched"&&isParticipant&&trade.state!=="matched"?undefined:
    feedback??(state.tradeProgress?.id===trade.id?state.tradeProgress:undefined);
  const busy=!!working||!!progress?.pending;
  const [actionError, setActionError] = useState<{
    error: Error;
    fundingAction?: FundingRequest["action"];
    earlyAction?:"cancel_early"|"return_cancelled";
    cancellationRevision?: string;
    publication?:{revision:string;generation:string};
  }>();
  const methods=useMemo(()=>d.paymentOptions.map(o=>o.method),[d.paymentOptions]);
  const [selectedMethod,setSelectedMethod]=useState(d.taker || methods.length===1 ? d.paymentMethod : preferredMethod && methods.includes(preferredMethod)?preferredMethod:"");
  const fundingContext={terms:d,available,pending:!!(progress?.pending&&progress.funding),now:at};
  const {action:fundingAction,targets,pendingFunding,retiredOffer,retiredDraft,draftInactive,fundingTermsAvailable,
    offerAvailable,fundingWindowClosed,waitingForMakerPairing,sellerSecureReview}=useMemo(()=>
    fundingReviewState(trade,actor,{...fundingContext,now}),[trade,actor,d,available,fundingContext.pending,now]);
  const [openedReview,setConfirmation]=useState<TradeReview>();
  const confirmation=useMemo(()=>reviewAfterRenewalApproval(openedReview,trade),[openedReview,trade]);
  const [acceptedReview,setAcceptedReview]=useState<TradeReview>();
  const [submittedMatch,setSubmittedMatch]=useState<Extract<TradeReview,{action:"match"}>>();
  const currentActor=useRef(actor);
  currentActor.current=actor;
  const [selectedAmount,setSelectedAmount]=useState<string>();
  useEffect(()=>setSelectedAmount(undefined),[trade.id,trade.revision,visible,state.sessionActor]);
  useEffect(()=>{if(offerAvailable&&confirmation?.action==="match")void wallet.prepareTrade(trade).catch(()=>{});},[offerAvailable,confirmation?.action,trade.id,d.generation,state.sessionActor]);
  const [marketRate,setMarketRate]=useState<ExchangeRate>(),[rateError,setRateError]=useState(""),[rateLoading,setRateLoading]=useState(false),[rateTick,setRateTick]=useState(0);
  // Recheck the latest committed room after wallet preparation. In production
  // the review reads the clock at the point of use, even between timer ticks.
  function reviewStatus(review:TradeReview){
    if(!tradeReviewIsCurrent(review,trade,actor,state.sessionActor,fundingContext))return "changed";
    if(review.action==="match"&&(!takeRateUsable(review.terms.acceptedRate,at)||
      review.terms.acceptedRate?.signature!==marketRate?.signature))return "reprice";
    return "current";
  }
  const currentReview=useRef(reviewStatus);
  useLayoutEffect(()=>{
    currentReview.current=reviewStatus;
    return ()=>{currentReview.current=()=>"changed";};
  });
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
    setRateError("");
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
  const recovery = useRef(state);
  recovery.current = state;
  const chatSession=useMemo(()=>chats??tradeChats(),[chats,state.sessionActor,state.accountID]);
  const scope=chatScope(trade,d,actor,state.sessionActor);
  const thread=useMemo(()=>chatSession.open(scope,state.connected),[chatSession,scope.identity]);
  const {draft,messages,loaded,admission,error:chatError}=useSyncExternalStore(thread.subscribe,thread.snapshot);
  const chatReady=admission===scope.admission;
  const canSubmitChat=chatReady||loaded&&!chatError;
  const clickStart = useRef(0),
    [feedbackMs, setFeedbackMs] = useState(0);
  const journey=useRef<{id:string;take?:number;chat?:number;ready?:number;release?:number;cancel?:number;refund?:number}>({id:trade.id});
  const actionArea = useRef<HTMLDivElement>(null);
  const observedAfterClick = useRef<Record<string, number>>({}),
    phaseAt = useRef<Record<string, number>>({});
  const peerPortrait = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const messageList = useRef<HTMLDivElement>(null),
    atBottom = useRef(true);
  const [chatExpanded,setChatExpanded]=useState(false);
  const [chatOverflows,setChatOverflows]=useState(false);
  useLayoutEffect(() => {
    const log=messageList.current;
    if(!log)return;
    if(atBottom.current)log.scrollTop=log.scrollHeight;
    setChatOverflows(log.scrollHeight>log.clientHeight+1);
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
  useLayoutEffect(()=>{
    if(visible&&working)actionArea.current?.parentElement?.querySelector("#trade-next-action")
      ?.scrollIntoView({block:"nearest",behavior:"instant"});
  },[visible,working]);
  useLayoutEffect(() => {
    if (clickStart.current && draft.saving)
      setFeedbackMs(performance.now() - clickStart.current);
  }, [draft.saving]);
  const {role,closed,sellerSecured,canChat,chatView,stage,securing}=tradeRoomStatus(trade,d,actor,visible,chatReady,!!submittedStatement);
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
  const {error,setCheckError}=useTradeSync({wallet,trade,actor,state,working:!!working,pending:!!progress?.pending,onTrade});
  useEffect(() => {
    if (ownActor) return;
    let alive = true;
    void wallet.tradeIdentity(trade.id).then(person=>{if(alive)onActor(person.actor);});
    return ()=>{alive=false;};
  }, [trade.id,state.sessionActor,ownActor]);
  useLayoutEffect(()=>{
    thread.observe(chatView?{
      wallet,trade,admission:scope.admission,revision:chatRevision,
      connected:state.connected,connecting:state.preparation?.phase==="connecting",
      onMessage(){
        if(appVisible()&&!matchMedia("(prefers-reduced-motion: reduce)").matches)
          peerPortrait.current?.querySelector(".identity-portrait")?.animate([
            {outline:"2px solid var(--accent)",outlineOffset:"0"},
            {outline:"1px solid transparent",outlineOffset:"6px"},
          ],{duration:380,easing:"ease-out"});
      },
    }:undefined);
  },[thread,scope.admission,chatView,chatRevision,state.connected,trade,wallet]);
  async function run(request:TradeReview|"decline"|"retract"|"sync") {
    const action=typeof request==="string"?request:request.action;
    let review=typeof request==="string"?undefined:request;
    clickStart.current = performance.now();
    observedAfterClick.current = {};
    if(review?.action==="match"){
      setSubmittedMatch(review);
      journey.current.take=clickStart.current;
      diagnosticStage("trade.takeConfirm",clickStart.current);
    }
    if(action==="release"||action==="cancel"||action==="refund")journey.current[action]=clickStart.current;
    setWorking({
      publish:"Preparing your deposit…",match:"Checking the offer…",lock:"Checking escrow…",
      paid:"Reporting your payment...",release:"Approving Bitcoin release…",withdraw:"Returning your deposit...",
      cancel_early:review?.earlyReturn?.kind==="closure"?"Returning your funds...":"Cancelling the trade...",return_cancelled:"Returning your funds...",
      cancel:"Sending your cancellation request...",decline:"Declining cancellation...",retract:"Withdrawing your request...",
      refund:"Sending your approval to cancel…",dispute:"Opening the dispute...",accept_ruling:"Approving the dispute payment...",sync:"Checking this trade...",
    }[action]);
    setCheckError(undefined);
    setActionError(undefined);
    let before = review?.trade??current.current;
    const session=recovery.current.sessionActor;
    try {
      if (action !== "sync") feedbackCue("commit");
      if(!['paid','decline','retract','sync'].includes(action))
        await wallet.prepareMarketplace();
      if(review?.action==="release"){
        review=reviewAfterRenewalApproval(review,current.current)!;
        before=review.trade;
      }
      const status=review&&currentReview.current(review);
      if(status==="changed"){
        throw new Error(review?.earlyReturn?"Review the updated return before continuing.":"This trade changed. Review the updated terms before trying again.");
      }
      if(status==="reprice"){
        setConfirmation(review);
        refreshMatchPrice();
        return;
      }
      const reply = review?.action==="match"
        ? await wallet.tradeAction({trade:current.current,action,appearance:review.choice.appearance,fiat:before.fiat_minor,
            rate:review.terms.acceptedRate,paymentMethod:review.choice.method,
            acceptedDescription:acceptedReview===review&&review.terms.contractDescription?review.terms.makerConsent.signature:undefined})
        : await wallet.tradeAction({trade:before,action,fundingClosure:review?.earlyReturn?.kind==="closure"});
      if (reply.trade&&recovery.current.sessionActor===session) onTrade(reply.trade);
    } catch (e) {
      const failure =
        e instanceof Error ? e : new Error("This action is saved. Check its result before starting another.");
      if (action === "sync" || failure instanceof FinancialPending) {
        setCheckError({id:before.id,revision:before.revision,error:failure});
      } else {
        setActionError({
          error: failure,
          ...(isFundingAction(action)?{fundingAction:action}:{}),
          ...(action==="publish"?{publication:{revision:before.revision,generation:details(before).generation}}:{}),
          ...(action==="cancel_early"||action==="return_cancelled"?{earlyAction:action}:{}),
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
    if(!d.statementDeadline||(at??Date.now())>=d.statementDeadline*1000)return;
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
        setRenewalFeedback({scope:review?approvalScope:renewalScope,approval:!!review,requested,message:error instanceof Error?error.message:"Could not check escrow renewal."});
      }
    }finally{if(requested)setWorking("");}
  }
  async function send(retryID?:string) {
    if(!canSubmitChat||draft.saving||(!retryID&&!draft.text.trim()))return;
    composer.current?.focus({preventScroll:true});
    atBottom.current=true;
    feedbackCue("send");
    clickStart.current=performance.now();observedAfterClick.current={};
    if(await thread.send(retryID)==="failed")feedbackCue("reject");
  }
  const buyerAutoPair=waitingForMakerPairing&&trade.maker_role==="buyer"&&!!d.directFunding?.autoPairBuyer;
  // A click or a failed preparation can render the retry before the clock ticks.
  const makerTimeoutAvailable=canCloseMakerTimeout(trade,actor,at??Date.now(),d);
  const lockAmount = contributionTotal(targets);
  const saleReserve=actor===trade.maker&&role==="seller"?d.directFunding?.autoPairSellerMaxSats:undefined;
  const reserve=BigInt(saleReserve??0);
  const reserveIssue=saleReserve&&sellerSecureReview?saleReserveIssue(reserve,lockAmount):undefined;
  const needsFunding = fundingAction==="publish"||fundingAction==="lock";
  const fundingReady = !connectionProblem && state.connected && state.preparation?.phase!=="paused";
  const missingReport=trade.state==="payment_sent"&&!d.paymentReport;
  const rotating=!!rotationTarget(d);
  const sellerCanRelease=trade.state==="payment_sent"&&role==="seller"&&!missingReport;
  // Display only: the next move is ours, so our face is Attentive and theirs is
  // Curious. It grants no authority and changes no state.
  const myTurn =
    needsFunding ||
    (role === "buyer" && trade.state === "funded") ||
    sellerCanRelease;
  const workerFailure = progress?.error;
  const savedTake=!role&&progress?.takeRecovery;
  const failure = actionError?.error || (!savedTake&&(error instanceof FinancialPending||workerFailure||!connectionProblem)
    ? error || (progress?.error?new Error(progress.error):undefined) : undefined);
  const checking = failure instanceof FinancialPending;
  const continueTake = offerAvailable&&!role&&checking;
  const retryFunding = actionError?.fundingAction===fundingAction?fundingAction:undefined;
  const publishIssue=retryFunding==="publish"&&failure instanceof PublishRefusal?failure.issue:undefined;
  const editTiming=publishIssue?.kind==="timing"&&onEditOfferTiming&&
    actionError?.publication?.revision===trade.revision;
  const suggestion=publishIssue?.kind==="timing"?publishIssue.suggestion:undefined;
  const publishWaiting=checking&&trade.state==="draft";
  const publishFeedback=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const notice=publishFeedback.current;
    if(!visible||!notice)return;
    notice.focus({preventScroll:true});
    notice.scrollIntoView({block:"center",behavior:"instant"});
  },[publishIssue,publishWaiting,visible]);
  const canSignRuling=trade.state==="disputed"&&!!role&&!!d.ruling&&rulingSigner(trade,role,d);
  const signedRuling=canSignRuling&&rulingConsent(trade,actor,d);
  const needsRulingConsent=canSignRuling&&!signedRuling;
  const {own:ownPerson,peer:peerPerson}=tradePeople(trade,actor,d);
  const shownPeer = role ? peerPerson : d.maker;
  // The public row can disappear before our private match arrives. Freeze
  // only the display. Signing still checks the live listing and review.
  // A competing wallet operation can refuse a take before any funds move.
  // Only the live command or its saved recovery owns the pending display.
  const takePending=!role&&busy;
  const pendingQuote=takePending&&submittedMatch?.actor===actor&&submittedMatch.session===state.sessionActor&&
    submittedMatch.trade.id===trade.id?submittedMatch:undefined;
  useEffect(()=>{if(!takePending)setSubmittedMatch(undefined);},[takePending]);
  const taking=!role&&(offerAvailable||takePending);
  const economics=trade.economics??DEFAULT_ECONOMICS;
  const rangeOffer=d.minimumFiat!==trade.maximum_fiat_minor;
  const liveRange=useMemo(()=>taking&&!takePending&&marketRate?.currency===trade.fiat_currency?
    quotedOfferRange(d.minimumFiat,trade.maximum_fiat_minor!,marketRate,d.premiumBps??0,trade.maker_bond_sats,trade.maker_role==="seller",economics):undefined,
    [taking,takePending,marketRate,trade,d,economics]);
  const enteredAmount=selectedAmount??minorText(liveRange?.minimum??d.minimumFiat,trade.fiat_currency);
  const {quote,selectedFiat,selectionError,takeAmount}=useMemo(()=>{
    if(!taking)return {quote:trade};
    if(takePending)return {quote:pendingQuote?.trade,selectedFiat:pendingQuote?.trade.fiat_minor,takeAmount:pendingQuote?.amount};
    let selectedFiat:string|undefined;
    try{
      selectedFiat=rangeOffer?currencyMinor(enteredAmount,trade.fiat_currency):d.minimumFiat;
      if(!marketRate)throw new Error(rateError||"Getting the current exchange rate…");
      const quote=selectTradeAmount(trade,selectedFiat,marketRate,d);
      return {quote,selectedFiat,takeAmount:contributionTotal(fundingContributions(quote,actor,undefined,true))};
    }catch(e){return {selectedFiat,selectionError:e instanceof Error?e.message:"Check the selected amount."};}
  },[taking,takePending,pendingQuote,rangeOffer,enteredAmount,trade,d,marketRate,rateError,actor]);
  const ownBitcoinAddress=role&&(role===trade.maker_role?d.maker:d.taker)?.bitcoinAddress;
  const awarded=d.allocation?allocateContributions(trade,d.allocation):undefined;
  const disputeOpener = d.dispute?.command.actor;
  const disputeOpenerRole = disputeOpener
    ? roleOf(trade, disputeOpener)
    : undefined;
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
  const retryEarly=actionError?.earlyAction==="cancel_early"&&canCancelEarly(trade,actor,d)?"cancel_early":
    actionError?.earlyAction==="return_cancelled"&&d.outcome==="early_refund"&&!earlyLeg?"return_cancelled":undefined;
  const earlyReturn=useMemo(()=>earlyReturnSummary(trade,actor,d),[trade,actor,d]);
  const peerCompensation=earlyReturn?.compensation??0n,penaltyFee=earlyReturn?.platformFee??0n;
  const cancelBond=peerCompensation+penaltyFee;
  const paysPenalty=makerTimeout?actor===trade.maker:cancelledByMe;
  const depositReturn=paysPenalty?lockedDeposit-cancelBond:lockedDeposit;
  const returnLabel=early&&!earlyLeg&&earlyReturn?.ownReturn?"Deposit to collect":
    early?"Deposit return pending":"Pending return";
  const refundToMe = BigInt(d.locks.find(lock=>lock.role===bondRole)?.value??0);
  const estimatedAmount = estimatedTrade(trade)&&!takePending;
  const waitingForMatch = trade.state === "listed" && actor === trade.maker && !expiredOffer(trade, now, d);
  const fundingLabel = sellerSecureReview?`Lock ${sats(String(lockAmount))} sats`:`Lock ${sats(String(lockAmount))} sats${trade.state==="draft"?" and publish offer":""}`;
  // A cached balance can describe the wallet, but cannot size a new top-up.
  const {required,shortfall,covered}=fundingNeed(fundingAction,takeAmount??lockAmount,fundingReady?state.availableSats:undefined,reserve);
  const needsFunds=shortfall>0n&&!busy&&!checking&&!!fundingAction&&!!quote;
  function addFunds(){
    if(!fundingAction||fundingReviewState(trade,actor,fundingContext).action!==fundingAction)return;
    if(!onFunding){onWallet();return;}
    // Pin the displayed selection, including a range's implicit minimum.
    if(taking&&rangeOffer)setSelectedAmount(enteredAmount);
    setConfirmation(undefined);
    onFunding({source:trade,actor,session:state.sessionActor,amount:shortfall,required,action:fundingAction,phase:"receiving",
      choice:taking&&selectedFiat?{fiat:selectedFiat,method:selectedMethod}:undefined});
  }
  const fundButton=<Button variant="primary" disabled={!fundingReady||taking&&(!selectedMethod||!actor||rateLoading||!!selectionError)}
    onClick={addFunds}>Receive {sats(String(shortfall))} sats</Button>;
  const ask=(action:TradeReview["action"])=>{
    if(isFundingAction(action)&&fundingReviewState(trade,actor,fundingContext).action!==action)return;
    if(action==="match"&&!quote)return;
    if(action==="match"&&!takeRateUsable(marketRate,at)){refreshMatchPrice();return;}
    feedbackCue("selection");
    setConfirmation(action==="match"&&quote
      ? captureTradeReview(quote,actor,state.sessionActor,{action,offer:trade,choice:{appearance:candidateAppearance,method:selectedMethod}})
      : action!=="match"?captureTradeReview(trade,actor,state.sessionActor,{action},at):undefined);
  };
  // Receive, the forced rate read and the final review share one selection.
  // A late rate may update the display but cannot restore a dismissed request.
  const step=funding&&(currentFunding(funding,visible?trade:undefined,actor,state.sessionActor)
    ? fundingStep(funding,{
      action:fundingAction,fiat:selectedFiat,method:selectedMethod,
      ready:fundingReady&&!checking&&!busy&&!confirmation,
      waitingForRate:!rateError&&(rateLoading||!marketRate),
      covered:covered&&!!quote&&(!taking||!rateError),
    }) : "dismiss");
  useEffect(()=>{
    if(!funding||step==="wait")return;
    if(step==="reprice"){
      refreshMatchPrice();
      onFunding?.({...funding,phase:"repricing"});
      return;
    }
    onFunding?.();
    if(step==="review")ask(funding.action);
  },[funding,step]);
  function withdrawOffer(){
    if(expiredOffer(trade,now,d))void run(captureTradeReview(trade,actor,state.sessionActor,{action:"withdraw"}));
    else ask("withdraw");
  }
  const handledReview=useRef<OfferReviewRequest|undefined>(undefined);
  useEffect(()=>{
    if(!visible||!offerReview||handledReview.current===offerReview||actor!==trade.maker||
      offerReview.trade.id!==trade.id||offerReview.trade.revision!==trade.revision)return;
    handledReview.current=offerReview;
    if(offerReview.action==="publish"){
      if(fundingAction==="publish"&&fundingReady&&covered&&!checking&&!busy)ask("publish");
    }else if(trade.state==="listed"||trade.state==="paused"){
      if(offerReview.action==="renew")void reviewReturnedOffer();
      else withdrawOffer();
    }
  },[offerReview,visible,actor,trade.id,trade.revision,trade.state]);
  useEffect(()=>{
    if(confirmation?.funding&&confirmation.action!==fundingAction)setConfirmation(undefined);
  },[fundingAction,confirmation]);
  const reviewedAmount=confirmation?.amount??0n;
  const reviewedSecure=confirmation?.action==="lock";
  const financialReview=confirmation?.funding?confirmation:undefined;
  const reviewedEconomics=confirmation?.trade.economics??DEFAULT_ECONOMICS;
  const cancellation=confirmation?.earlyReturn?.kind==="voluntary"?confirmation.earlyReturn:undefined;
  const closure=confirmation?.earlyReturn?.kind==="closure"?confirmation.earlyReturn:undefined;
  const unlockAt=closure?.unlockAt;
  const status=confirmation&&reviewStatus(confirmation);
  const reviewChanged=status==="changed";
  const priceChanged=status==="reprice";
  const reviewedOption=confirmation?.action==="match"?confirmation.terms.paymentOptions.find(o=>o.method===confirmation.choice.method):undefined;
  const instructionsReview=confirmation?.action==="match"&&confirmation.terms.contractDescription?confirmation:undefined;
  const instructionsAccepted=!instructionsReview||!reviewChanged&&acceptedReview===instructionsReview;
  const cancellationRequester = d.cancellation?.command.actor === actor;
  const cancellationWaiting = cancellationRequester
    ? "You asked to cancel. Waiting for the other trader to agree or decline."+(chatReadOnly?"":" You can keep using chat.")
    : "The other trader asked to cancel. Agree only if no payment is owed.";
  const agreedReturn=trade.state==="refunding"&&d.outcome==="refund";
  const settling=agreedReturn||trade.state==="releasing";
  const waitingOnMaker=waitingForMakerPairing&&actor===trade.taker&&!fundingWindowClosed;
  const approvingPayment=trade.state==="matched"&&d.makerBondPaired&&d.locks.length===2&&!d.outcome;
  const waiting = missingReport
      ? "The buyer’s signed payment report is missing. Reopen this trade to check again."
    : agreedTimeElapsed && trade.state==="payment_sent"
      ? "The payment window has ended. The payment report still counts. The seller can release Bitcoin after confirming receipt."
    : agreedTimeElapsed
      ? "The payment window has ended. The buyer can still report a payment already sent. The seller can release Bitcoin after confirming receipt."
    : trade.state === "draft"||trade.state==="listed"?undefined
      : trade.state === "paused"?"Paused · Hidden from the market. Your deposit stays locked."
        : trade.state === "matched"
          ? d.outcome==="pairing"
            ? trade.maker_role==="seller"?"Confirming the seller’s Bitcoin and deposit…":"Confirming the buyer’s deposit…"
            : pendingFunding
            ? fundingWindowClosed?"The funding window ended. Checking the saved attempt before closing the trade.":"Waiting for confirmation of the locked funds."
            : fundingWindowClosed&&!d.makerBondPaired
              ? "The funding window has ended."
              : actor===trade.maker && role==="seller" && needsFunding && !sellerSecured
                ? saleReserve
                  ? reserveIssue==="overLimit"?"The new quote exceeds the amount set aside. Review the sale before funding."
                    :reserveIssue==="smallChange"?"The new quote would leave less than 330 sats in change. Review funding to continue."
                    :"Your unlocked wallet will try to fund this sale. You can also review it now."
                  : "Your offer was accepted."
              : buyerAutoPair ? waitingOnMaker?"The buyer’s wallet secures the deposit automatically.":"Your wallet is securing your deposit automatically…"
              : waitingForMakerPairing ? waitingOnMaker?`Waiting for the ${trade.maker_role} to secure the trade.`:"Your offer was accepted. Secure the trade to continue."
              : needsFunding
              ? "Your offer was accepted. Lock your share of the funds to continue."
              : approvingPayment
                ? role==="buyer"?"Approving your payout…":"Waiting for the buyer’s wallet to approve the payout automatically."
                : fundingWaiting(trade, d.locks,!!d.makerBondPaired)
          : trade.state === "funded" && !chatReady
            ? loaded?"Updating secure chat…":"Opening secure chat…"
            : trade.state === "funded"
              ? rotating?"Escrow is updating. Wait before sending payment.":undefined
              : trade.state === "payment_sent"
                ? rotating?"Updating escrow before release…":role === "seller"
                  ? `The buyer reported paying ${fiat(trade.fiat_minor,trade.fiat_currency)} ${trade.fiat_currency}. Check that you received it before releasing Bitcoin.`
                  : "Waiting for seller confirmation and Bitcoin release"
                : trade.state === "withdrawing"
                  ? `Returning your ${sats(trade.maker_bond_sats)}-sat deposit.${d.released?" Keep this offer open.":""}`
                  : trade.state === "withdrawn"
                    ? "Your full deposit has returned to your wallet."
                    : trade.state === "cancelling"
                      ? cancellationWaiting
                      : trade.state === "refunding"
                        ? early
                          ? !makerTimeout&&earlyLeg&&!earlyLeg.observed?"Completing your saved payment.":undefined
                          :d.preparation?"Waiting for confirmation of both returns…"
                          :role==="seller"?"Your wallet is preparing both returns…":"The seller’s wallet starts both returns automatically when online and unlocked."
                        : trade.state === "refunded"
                          ? early?"The cancellation payments are confirmed.":"Locked funds have returned. No fee or penalty was charged."
                          : trade.state === "disputed"
                            ? d.ruling
                              ? `Review the platform's ruling. ${d.executor?`The ${d.executor}`:d.approvers==="either"?"Either trader":`The ${d.approvers}`} can approve the payment.`
                              : undefined
                            : trade.state === "adjudicating"
                              ? d.bitcoin?"The unilateral exit is approved. Arket will check for confirmation.":role===d.executor?"Completing the approved dispute payment.":`Waiting for the ${d.executor} to complete the approved payment.`
                              : trade.state === "resolved"
                                ? "The dispute payment is complete."
                                : trade.state === "releasing"
                                  ? d.preparation?"Waiting for confirmation of the Bitcoin transfer…":"Preparing the Bitcoin transfer…"
                                  : "Your trade is complete.";
  const reconcilePairing=trade.state==="matched"&&actor===trade.taker&&d.outcome==="pairing"&&!!d.pairingConsent;
  const actionStatus = savedTake?progress.stage
    : settling?trade.state==="releasing"&&feedback?.phase==="releasing"&&feedback.pending?feedback.stage:waiting
    : approvingPayment&&progress?.funding?waiting
    : progress?.pending?progress.stage:working||waiting;
  const milestone=approvingPayment?"Deposits locked"
    : waitingOnMaker?"Offer accepted"
    : takePending&&actionStatus==="Confirming the match…"?"Funds locked"
    : actionStatus==="Publishing the offer…"?"Offer deposit locked"
    : trade.state==="releasing"?"Release approved"
    : trade.state==="cancelling"?"Cancellation requested"
    : agreedReturn?d.preparation?"Return prepared":"Return agreed"
    : trade.state==="adjudicating"?"Ruling approved"
    : undefined;
  // A single user-facing step spans pairing, payout authorization and chat
  // verification. Gaps between their worker requests are part of that step.
  const verifyingSecurity = approvingPayment || securing && (
    trade.state === "funded" ||
    sellerSecured ||
    actor === trade.maker && (!waitingForMakerPairing||buyerAutoPair) && !fundingWindowClosed && !d.makerBondPaired && !pendingFunding && d.locks.some(lock => lock.role === "taker_bond")
  );
  const openingWallet=!state.connected&&state.preparation?.phase==="connecting";
  const verificationIssue = verifyingSecurity && (
    (trade.state === "funded" || sellerSecured) && !chatReady&&chatError ||
    (failure ? "Securing this trade is paused." : !state.connected&&!openingWallet ? "Reconnect your wallet to continue securing this trade." : "")
  );
  const securityStatus = verificationIssue || (openingWallet?"Opening your wallet…":
    working||progress?.pending&&progress.funding?actionStatus:waiting);
  const securityWorking=(busy||verifyingSecurity||waitingOnMaker&&buyerAutoPair||d.outcome==="pairing")&&!verificationIssue&&!failure;
  // A background chat recheck must not stack the old progress panel above
  // the payment action and move the composer under an active tap.
  const buyerApproval=approvingPayment&&role==="buyer";
  const payoutProgress=buyerApproval||trade.state==="funded"&&role==="buyer"&&busy;
  const securityProgress=visible&&(approvingPayment||securing&&(trade.state!=="funded"||!loaded||busy))&&
    <TradeProgress id="trade-next-action" message={securityStatus} milestone={milestone}
      label="Securing trade funds" working={securityWorking} background={!working}
      detail={waitingOnMaker&&chatReady&&canChat?"You can use chat while you wait.":"Keep Arket unlocked while the wallet checks escrow."}/>;
  const escrowExpiresSoon=rotating||!!d.escrowExpiresAt&&d.escrowExpiresAt*1000<=now+ESCROW_RENEWAL_WINDOW_MS;
  const renewalPolicy=escrowRenewalPolicy(trade,d,actor);
  const quietRenewalDue=renewalPolicy.quiet&&escrowExpiresSoon;
  const renewalScope=JSON.stringify([state.sessionActor,trade.id,trade.revision,state.recoveryRevision,escrowExpiresSoon]);
  const approvalScope=JSON.stringify([state.sessionActor,actor,trade.id,d.generation,trade.maker,trade.taker,trade.state,d.locks]);
  const checkedRenewal=useRef("");
  const renewalIssue=renewalFeedback?.scope===(renewalFeedback?.approval?approvalScope:renewalScope)?renewalFeedback:undefined;
  useEffect(()=>{
    if(visible===false||!state.connected){checkedRenewal.current="";return;}
    if(at!==undefined||busy||!role||!quietRenewalDue&&!renewalPolicy.prompt)return;
    if(checkedRenewal.current===renewalScope||renewalIssue?.approval)return;
    void paidRenewal();
  },[visible,at,busy,quietRenewalDue,renewalScope,renewalIssue?.approval,role,actor,state.connected,state.sessionActor,trade.id,trade.revision,trade.state]);
  const headerWaiting = !closed && !busy && !failure && !!role && !agreedTimeElapsed && (
    trade.state === "payment_sent" && role === "buyer" ||
    trade.state === "cancelling" ||
    !settling&&["withdrawing", "refunding", "adjudicating"].includes(trade.state)
  ) ? waiting : undefined;
  const showActionStatus=visible&&!securing&&!approvingPayment&&!settling&&!closed&&(!d.dispute||busy)&&
    (savedTake||busy||Boolean(waiting&&!headerWaiting));
  const sentAmount=trade.state==="funded"&&role==="buyer"&&d.paymentReadyAt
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
          <dd>{taking&&!quote?"—":d.dispute?(awarded?`${awarded.arbiter.toLocaleString()} sats`:"Set by the ruling"):`${estimatedAmount?"≈ ":""}${sats(String(myFee))} sats`}</dd>
        </div>
        {(d.dispute||terminalOutcome)&&<div>
          <dt>
            {d.dispute ? "You receive" : returnLabel}
          </dt>
          <dd>{d.dispute?(awarded&&role?`${awarded[role].toLocaleString()} sats`:"Not decided"):`${sats(String(agreedReturn?refundToMe:depositReturn))} sats`}</dd>
        </div>}
      </dl>
      {terminalOutcome && <p className="caption">
        {d.dispute?"The ruling divides the trade amount and both deposits. It may include a platform dispute fee. There is no separate trade fee.":early?"The trader who cancels or misses a funding deadline pays a penalty. The rest of the deposit returns to that trader. No trading fee applies.":"Cancellation returns only locked funds. No trade fee or penalty applies."}
      </p>}
    </>
  );

  const conversation = !closed && !!role && (trade.state==="matched" || canChat);
  useLayoutEffect(()=>{
    const log=messageList.current,chat=log?.parentElement;
    if(!visible||!conversation||!chat||!log)return;
    // A pending scroll event can see the new height before ResizeObserver.
    // Measure against the previous viewport to preserve the reader's place.
    let previousHeight=log.clientHeight;
    const resize=new ResizeObserver(()=>{
      const height=log.clientHeight;
      if(height<previousHeight&&log.scrollHeight-log.scrollTop-previousHeight<32){
        atBottom.current=true;
        log.scrollTop=log.scrollHeight;
      }
      previousHeight=height;
      setChatOverflows(log.scrollHeight>height+1);
      revealComposer();
    });
    resize.observe(log);
    if(composer.current)resize.observe(composer.current);
    const viewport=window.visualViewport;
    function revealComposer(){
      const field=composer.current;
      if(!field||field!==document.activeElement)return;
      const keyboard=viewport?viewport.offsetTop+viewport.height:innerHeight;
      const nav=document.querySelector(".shell-sidebar")?.getBoundingClientRect();
      const bottom=nav&&nav.width===innerWidth?Math.min(keyboard,nav.top):keyboard;
      const overlap=field.getBoundingClientRect().bottom+8-bottom;
      if(overlap>0)window.scrollBy({top:overlap,behavior:"instant"});
    }
    chat.addEventListener("focusin",revealComposer);
    viewport?.addEventListener("resize",revealComposer);
    return ()=>{
      resize.disconnect();
      chat.removeEventListener("focusin",revealComposer);
      viewport?.removeEventListener("resize",revealComposer);
    };
  },[visible,conversation,trade.state,canChat,chatReadOnly]);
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
      delete sample.take;sample.chat=sample.ready=performance.now();
    }
    if(sample.chat!==undefined&&chatReady&&canChat){
      record("matchToChat",sample.chat);delete sample.chat;
    }
    if(sample.ready!==undefined&&trade.state==="funded"&&d.paymentReadyAt){
      record("matchToReady",sample.ready);delete sample.ready;
    }
    if(sample.cancel!==undefined&&cancellationRequester){
      record("cancelToRequest",sample.cancel);delete sample.cancel;
    }
    if(sample.refund!==undefined&&trade.state==="refunded"&&d.outcome==="refund"&&d.refundConsent?.command.actor===actor){
      record("refundToReceipt",sample.refund);delete sample.refund;
    }
    if(sample.release!==undefined&&trade.state==="completed"){
      record("releaseToReceipt",sample.release);delete sample.release;
    }
  },[trade,actor,chatReady,canChat]);
  let chatHint;
  if(trade.state==="matched"){
    if(makerTimeoutAvailable){
      chatHint=role==="buyer"?"No payment is due.":undefined;
    }else if(role==="buyer"){
      chatHint=sellerFunded(trade,d)
        ?"Wait until escrow is ready before paying."
        :"The seller can reply once they lock their Bitcoin.";
    }else if(!canChat){
      chatHint=needsFunding&&fundingReady&&!busy&&!saleReserve
        ?"You can read messages now. Lock your Bitcoin to reply."
        :"You can read messages now and reply once your Bitcoin is locked.";
    }
  }
  const showAmounts = !conversation && !d.dispute && !closed;
  const makerInstructions = d.contractDescription && (
    <section className="contract-description trade-room-instructions" aria-label="Maker’s instructions">
      <h3>Maker’s instructions</h3>
      <p className="contract-description-text">{d.contractDescription}</p>
    </section>
  );
  const paymentWindow = (id:string) => {
    const seconds=d.paymentOptions.find(option=>option.method===id)?.seconds;
    return seconds ? formatWindow(seconds) : "";
  };
  const fixedMethod=taking && methods.length===1 && selectedMethod===methods[0];
  const buying = ownRole==="buyer";
  const bitcoinLabel = taking ? (buying ? "You receive" : "You give") : (buying ? "You buy" : "You sell");
  const fiatLabel = buying ? (taking ? "You give" : "You pay") : "You receive";
  const upperBound = rangeOffer && estimatedAmount && role ? " up to" : "";
  const reviewFee=financialReview&&<div>
    <dt>{financialReview.trade.state==="draft"&&financialReview.terms.minimumFiat!==financialReview.trade.maximum_fiat_minor
      ? `Platform fee at maximum · ${percentText(reviewedEconomics.makerFeeBps)}%`
      : financialReview.trade.economics?`Platform fee · ${percentText(financialReview.actor===financialReview.trade.maker?reviewedEconomics.makerFeeBps:reviewedEconomics.takerFeeBps)}%`:"Platform fee"}</dt>
    <dd>{financialReview.estimatedFee?"≈ ":""}{sats(String(financialReview.fee))} sats</dd>
  </div>;
  const bitcoinAmount = (
    <div>
      <span>{terminalOutcome ? "Trade amount" : bitcoinLabel+upperBound}</span>
      <strong>
        {taking&&!quote?"—":`${estimatedAmount?"≈ ":""}${sats(taking?quote!.principal_sats:trade.principal_sats)}`}
        <small> sats</small>
      </strong>
      {estimatedAmount && <span className="trade-estimate-note">{taking?"Fixed when you accept.":"Fixed when someone accepts."}</span>}
    </div>
  );
  const fiatAmount = (
    <div>
      <span>{terminalOutcome ? "Agreed payment" : fiatLabel+upperBound}</span>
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
      <PaymentTerms methods={!d.taker&&!taking?methods:undefined}
        method={pendingQuote?.choice.method??(d.taker?d.paymentMethod:selectedMethod)} premiumBps={d.premiumBps} explain={taking&&!takePending}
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
      : <Disclosure title="Escrow details">{renewalAction}</Disclosure>
  );
  const helpActions = role && trade.state==="matched" ? (
    <div className="trade-action-help">
      <div className="help-label">
        <Button variant="quiet" disabled={busy||!state.connected||!canCancelEarly(trade,actor,d)} onClick={()=>ask("cancel_early")}>
          {retryEarly==="cancel_early"?(makerTimeoutAvailable?"Review return again":"Review cancellation again"):makerTimeoutAvailable?"Recover locked funds":"Cancel trade"}
        </Button>
        {!makerTimeoutAvailable&&<HelpTip label="early cancellation">Before payment is ready, you can cancel once your deposit is confirmed. The penalty is {percentText(economics.slashBps)}% of the matched deposit. The other trader receives {percentText(10000-economics.slashPlatformBps)}% of that penalty and the platform receives {percentText(economics.slashPlatformBps)}%. Review the exact amounts before confirming. Any sale amount you locked is returned. A pending deposit or move must finish first.</HelpTip>}
      </div>
      {disputeAction}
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
  const {copied,copyDetail}=useBankingReturn(visible&&role&&!closed?state.accountID:undefined,
    trade,messageList,atBottom,conversation&&!!chatView&&!chatReady&&!chatError);
  const chat = conversation && (
        <section key="chat" className="trade-chat-area" aria-label="Chat">
          <header>
            <div className="help-label"><h3>Chat</h3><HelpTip label="trade chat">Only you and the other trader can read this chat. In a dispute, you can share the full saved chat with the arbiter or keep it private.</HelpTip></div>
            {banking&&<Button variant="quiet" aria-label="Copy payment amount" onClick={()=>void copyDetail("amount",minorText(trade.fiat_minor,trade.fiat_currency))}>
              {fiat(trade.fiat_minor,trade.fiat_currency)} {trade.fiat_currency}
              {copied==="amount"?<Check size={16} aria-hidden="true"/>:<Copy size={16} aria-hidden="true"/>}
            </Button>}
            {(chatOverflows||chatExpanded)&&<Button className="icon-button" variant="quiet"
              aria-label={chatExpanded?"Collapse chat":"Expand chat"} aria-expanded={chatExpanded}
              onClick={()=>setChatExpanded(!chatExpanded)}>
              {chatExpanded?<Minimize2 aria-hidden="true"/>:<Maximize2 aria-hidden="true"/>}
            </Button>}
          </header>
          {copied&&<p className={copied==="failed"?"caption":"sr-only"} role="status">{copied==="failed"?"Couldn’t copy. Try again.":"Copied"}</p>}
          {chatHint&&<p className="chat-hint caption" role="status">{chatHint}</p>}
          <div
            ref={messageList}
            className={chatExpanded?"chat-transcript is-expanded":"chat-transcript"}
            role="log"
            aria-label="Trade messages"
            tabIndex={chatOverflows?0:-1}
            aria-relevant="additions text"
            onScroll={(event) => {
              const list = event.currentTarget;
              atBottom.current =
                list.scrollHeight - list.clientHeight - list.scrollTop < 32;
            }}
          >
            {!chatReady&&!loaded&&!chatError&&<p className="caption" role="status">Loading conversation…</p>}
            {!messages.length && loaded && role && trade.state!=="matched" && <p className="caption">{emptyTradeChat(trade.state,role,canChat&&!chatReadOnly)}</p>}
            {(chatReady||loaded) && messages.map((message) => (
              <div
                className={`chat-message ${message.actor === actor ? "is-own" : ""}`}
                key={message.id}
              >
                {message.actor===actor
                  ? <small className={message===draft.saving||message.pending?"caption":"sr-only"}>You{message===draft.saving?" · saving…":message.pending?" · queued":""}</small>
                  : <div className="chat-message-author">
                  <Persona
                    publicKey={message.actor}
                    appearance={message.actor===d.maker.actor?d.maker.appearance:d.taker?.appearance}
                    name="short"
                    tint
                  />
                  {banking&&<Button variant="quiet" className="copy-detail" aria-label="Copy payment details from message"
                    onClick={()=>void copyDetail(message.id,message.text)}>
                    {copied===message.id?<Check size={15} aria-hidden="true"/>:<Copy size={15} aria-hidden="true"/>}
                  </Button>}
                </div>}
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
                void send();
              }}
            >
              {draft.error&&<Notice tone="danger">{draft.error}</Notice>}
              {draft.refused?.map(message=><div key={message.id} className="chat-message is-own">
                <p>{message.text}</p>
                {draft.text
                  ? <Button variant="quiet" disabled={!canSubmitChat||!!draft.saving} onClick={()=>void send(message.id)}>Retry unsent message</Button>
                  : <Button variant="quiet" onClick={()=>{
                    thread.restore(message.id);
                    composer.current?.focus({preventScroll:true});
                  }}>Edit unsent message</Button>}
              </div>)}
              <textarea ref={composer} aria-label="Message" placeholder="Message" rows={1}
                disabled={!chatReady&&!loaded} value={draft.text} maxLength={2000}
                onChange={event=>thread.edit(event.target.value)}/>
              <Button
                type="submit"
                onMouseDown={event=>event.preventDefault()}
                disabled={!canSubmitChat || !!draft.saving || !draft.text.trim()}
              >
                Send
              </Button>
            </form>}

        </section>
      );
  const heading=navigation&&<TradeNavigation {...navigation} trade={trade} actor={actor}
    take={takePending&&!pendingQuote?null:taking?{
      fiat:takePending||selectedAmount!==undefined?quote?.fiat_minor:undefined,
      method:pendingQuote?.choice.method??selectedMethod,
    }:undefined}/>;
  if(actor===trade.maker && (makerTimeout || fundingWindowClosed && trade.taker && canCloseMakerTimeout(trade,trade.taker,now,d))){
    const settled=early?.penalty?.observed || trade.state==="refunded";
    return <>{heading}<section className="trade-actions"><div className="receipt">
      <h3>The funding window ended</h3>
      <p>You missed the deadline to secure the trade.</p>
      <dl className="value-list"><div><dt>{settled?"Deposit forfeited":"Deposit subject to penalty"}</dt><dd>{sats(String(makerPenalty(trade)))} sats</dd></div></dl>
      <Button variant="quiet" onClick={onWallet}>Open wallet</Button>
    </div></section></>;
  }
  if(d.rollover)return <>{heading}<section role="status"><h2>Renewing offer…</h2></section></>;
  if (!role && trade.state==="completed") {
    return <>{heading}<Empty title="This offer is no longer available">Return to Market to choose another offer.</Empty></>;
  }
  const selfPortrait = (
    <div className="trade-persona is-own">
      <span>{role?`You · ${role}`:takePending?"You":"You · reviewing offer"}</span>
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
  const principalSign = role==="buyer"?"+":"−";
  return (
    <>
      {heading}
      {!!helpActions && !d.dispute && !closed && !!d.followUpAt && now>=d.followUpAt*1000 && <Notice tone="caution">If payment is still unresolved, use the trade options to get help.</Notice>}
      <header className={`trade-introduction ${conversation ? "is-conversation" : ""}`}>
        {stage!==undefined && !taking && !draftInactive && !retiredDraft && !expiredOffer(trade,now,d) && (
          <ol className="progress-rail" aria-label="Trade progress">
            {["Offer", trade.state==="paused"?"Paused":"Public", "Match", "Pay", "Finish"].map((label, i) => (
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
        {!payoutProgress&&securityProgress}
        {visible&&settling&&<TradeProgress id="trade-next-action" message={actionStatus} milestone={milestone}
          working={!failure&&state.connected} background
          detail={role==="seller"?"Keep Arket open and unlocked. No further approval is needed."
            :agreedReturn?"Both traders agreed. No further approval is needed.":"The seller approved release. No further approval is needed."}/>}
        {!takePending&&<div className="trade-window"><DeadlineChip state={trade.state} terms={d} now={now}/></div>}
      </header>
      {showAmounts && (!takePending||pendingQuote) && amounts}
      {!conversation && !showAmounts && makerInstructions}
      <section
        ref={actionArea}
        className={`trade-actions ${conversation ? "is-conversation" : ""} ${d.dispute && !busy && !failure ? "is-passive" : ""}`}
        data-trade-state={trade.state}
        data-trade-id={trade.id}
        data-feedback-ms={feedbackMs}
        data-locked-outputs={d.locks.length}
        aria-label="Next trade action"
      >
        {payoutProgress&&securityProgress}
        {showActionStatus && <TradeProgress id="trade-next-action" message={actionStatus}
          milestone={milestone} working={busy}
          detail={pendingQuote?`You approved ${sats(String(pendingQuote.amount))} sats for this trade.`
            :conversation&&canChat&&chatReady&&!chatReadOnly?"Waiting for confirmation. You can keep using chat."
            :"Keep Arket open while your wallet checks."}/>}
        {draftInactive?<p role="status">This draft has expired. Create a new offer.</p>
          :retiredDraft&&<p role="status">Ark changed its signing key. Create a new offer.</p>}
        {!role&&!takePending&&!savedTake&&(!available||trade.state==="listed"&&!fundingTermsAvailable)&&<p role="status">This offer is no longer available. Return to the market to choose another.</p>}
        {taking && !takePending && (
          <>
          {!fixedMethod && <MethodChoices receiving={ownRole==="seller"} methods={methods} selected={selectedMethod}
            onSelect={setSelectedMethod} disabled={busy} timing={paymentWindow}/>}
          {rangeOffer&&<Field label={`Trade amount (${trade.fiat_currency})`}
            hint={`Choose ${fiat(liveRange?.minimum??d.minimumFiat,trade.fiat_currency)}–${fiat(liveRange?.maximum??trade.maximum_fiat_minor!,trade.fiat_currency)} ${trade.fiat_currency}.`}>
            <input inputMode="decimal" enterKeyHint="done" autoComplete="off" value={enteredAmount}
              onFocus={event=>{if(selectedAmount===undefined)event.currentTarget.select();}}
              onChange={event=>setSelectedAmount(event.target.value)} disabled={busy}/>
          </Field>}
          <div className="offer-rate"><div>{rateLoading?<span role="status">Getting the current rate…</span>:rateError?<span>{rateError}</span>:marketRate?<><strong>{exchangeRateLabel(marketRate,d.premiumBps)}</strong><small>{premiumLabel(d.premiumBps)}</small></>:null}</div><Button variant="quiet" disabled={rateLoading||busy} onClick={()=>setRateTick(n=>n+1)}>{rateError?"Try rate again":"Update rate"}</Button></div>
          {rangeOffer&&quote&&<p className="caption">Maker deposit at risk: {sats(String(makerPenalty(quote)))} sats</p>}
          {selectionError&&!rateLoading&&!rateError&&<Notice tone="caution">{selectionError}</Notice>}
          {!needsFunds&&<Button
            variant="primary"
            disabled={!fundingReady || busy || rateLoading || !!rateError || fundingAction!=="match" || !selectedMethod || !!selectionError}
            onClick={() => ask("match")}
          >
            {retryFunding==="match"?"Try accepting again":takeAmount===undefined?"Accept offer":`Lock ${sats(String(takeAmount))} sats and accept offer`}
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
        {fundingAction && !fundingReady && !connectionProblem && !busy && !failure && !(securing && openingWallet) && (
          state.preparation?.phase==="paused"
            ? <Notice tone="caution" role="status">Wallet checks are paused. <Button onClick={onWallet}>Open wallet</Button></Notice>
            : <TradeProgress message="Checking your available funds…" label="Checking available funds" working/>
        )}
        {needsFunding && !busy && !needsFunds && !publishIssue && (
          <Button
            variant="primary"
            disabled={checking || verifyingSecurity || !fundingReady}
            onClick={() => ask(fundingAction)}
          >
            {retryFunding==="publish"?"Review publishing again":retryFunding==="lock"?"Review funding again":fundingLabel}
          </Button>
        )}
        {sentAmount && !busy && (
          <Button
            variant="primary"
            disabled={!state.connected}
            onClick={() => ask("paid")}
          >
            I've sent {sentAmount} {trade.fiat_currency}
          </Button>
        )}
        {quietRenewalDue&&role&&currentRenewal&&
          <Button disabled={busy||!state.connected} onClick={()=>setShowRenewalReview(true)}>Review escrow renewal fee</Button>}
        {!d.dispute&&renewalNotice}
        {sellerCanRelease && !busy && (
          <Button
            variant="primary"
            disabled={rotating || !state.connected}
            onClick={() => ask("release")}
          >
            Release Bitcoin
          </Button>
        )}
        {trade.state === "cancelling" && role && !busy && (cancellationRequester ? (
          <Button onClick={() => void run("retract")}>Withdraw my request</Button>
        ) : (
          <>
            <Button disabled={rotating} onClick={() => ask("refund")}>Agree to cancel and return funds</Button>
            <Button onClick={() => void run("decline")}>Decline and continue trade</Button>
          </>
        ))}
        {trade.state === "completed" && (
          <div className="receipt exchange-receipt" role="status">
            <h3>{statusText(role==="buyer"?"Bitcoin received.":"Trade complete.")}</h3>
            <strong className="receipt-principal">{principalSign}{sats(trade.principal_sats)} <small>sats</small></strong>
            <p>{role==="buyer" ? "Your Bitcoin is ready to spend." : "The buyer received the Bitcoin."}</p>
            <dl className="value-list">
              <div><dt>Agreed payment</dt><dd>{fiat(trade.fiat_minor,trade.fiat_currency)} {trade.fiat_currency}</dd></div>
              <div><dt>Payment method</dt><dd>{paymentMethod(d.paymentMethod)?.name ?? d.paymentMethod}</dd></div>
              <div><dt>Premium</dt><dd>{premiumPercent(d.premiumBps??0)}</dd></div>
              <div><dt>Platform fee</dt><dd>{sats(String(myFee))} sats</dd></div>
              <div><dt>{myFee?"Deposit returned after fee":"Deposit returned"}</dt><dd>{sats(String(deposit - myFee))} sats</dd></div>
              {myFee>0n&&<div><dt>Net after fee</dt><dd>{principalSign}{sats(String(BigInt(trade.principal_sats)+(role==="buyer"?-myFee:myFee)))} sats</dd></div>}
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
            {cancelledByMe&&statusText("The other trader can collect their own funds independently.")}
          </p>:!earlyLeg&&earlyReturn&&earlyReturn.ownReturn>0n?<Button variant="primary" disabled={busy||!state.connected} onClick={()=>ask("return_cancelled")}>{retryEarly==="return_cancelled"?"Review return again":`Return my ${sats(String(earlyReturn.ownReturn))} sats`}</Button>:!earlyLeg?<p>You have no locked contribution to return.</p>:null}
          {earlyLeg?.observed&&!!earlyReturn?.ownReturn&&<dl className="value-list">
            <div><dt>Returned to you</dt><dd>{sats(String(earlyReturn.ownReturn))} sats</dd></div>
          </dl>}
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
            {early&&<p>{cancelledByMe?`You paid a ${sats(String(cancelBond))}-sat penalty.`:`Your total includes ${sats(String(peerCompensation))} sats in compensation.`}</p>}
            <Button variant="primary" onClick={onWallet}>Open wallet</Button>
          </div>
        )}
        {trade.state === "resolved" && (
          <div className="receipt" role="status">
            <Check aria-hidden="true" />
            <h3>{statusText(d.bitcoin?.observed?"Unilateral exit complete.":"Dispute settled.")}</h3>
            {awarded?<DisputePayouts totals={awarded} settledFor={role}/>:<p>The agreed dispute payment is complete.</p>}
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
              {!needsFunds&&<Button disabled={busy||!fundingReady} onClick={()=>ask("publish")}>Try again</Button>}
            </>:
            publishIssue?.kind==="wallet"?<Button disabled={busy||!fundingReady} onClick={()=>ask("publish")}>Try again</Button>:
            failure instanceof WalletPaymentPending || progress?.blocked==="wallet-payment" ? <Button onClick={onWallet}>Check wallet payment</Button> : !retryFunding && !retryEarly && !continueTake && (actionError||checking||reconcilePairing) && !needsRulingConsent && (
              <Button disabled={busy} onClick={() => void run("sync")}>Check progress</Button>
            )}
          </Notice>
          </div>
        )}
        {trade.state==="matched"&&!buyerApproval&&helpActions}
      </section>
      {chat}
      {buyerApproval?<Disclosure title="More trade options">{helpActions}</Disclosure>:!busy&&trade.state!=="matched"&&helpActions}
      {conversation&&makerInstructions}
      {role && d.dispute && ["disputed", "adjudicating", "resolved"].includes(trade.state) && (
        <section className="dispute-evidence" aria-label="Dispute">
          {trade.state!=="resolved"&&<>
            {!d.ruling&&!submittedStatement&&!d.priorRuling&&<div className="dispute-opener">
              <h3>{disputeOpener === actor ? "You opened this dispute" : `The ${disputeOpenerRole ?? "other trader"} asked for arbitration`}</h3>
              <p>The chat with the other trader is frozen. Funds stay in escrow during review.</p>
              {d.statementDeadline&&<StatementDeadline end={d.statementDeadline} now={now} urgent>
                {statementExpired?<p>The 24-hour window has closed. The arbiter can rule without your statement. You risk losing the settlement.</p>:
                  <p>Each trader has 24 hours. Submit your statement by the deadline or you risk losing the settlement.</p>}
              </StatementDeadline>}
            </div>}
            {currentRenewal&&!showRenewalReview&&!needsRulingConsent&&
              <Button disabled={busy} onClick={()=>setShowRenewalReview(true)}>Review required escrow renewal</Button>}
            {renewalNotice}
            {!d.ruling ? (
              d.priorRuling ? <p>The ruling is saved. Arket is preparing the payout.</p> : submittedStatement ? (
                <StatementReceipt payload={submittedStatement.command.payload} expired={statementExpired}
                  both={!!(trade.taker&&d.evidence?.[trade.maker]&&d.evidence[trade.taker])}/>
              ) : statementExpired ? (
                statement&&<Disclosure title="Your unsent statement"><p dir="auto">{statement}</p></Disclosure>
              ) : (
                <div className="dispute-statement">
                  <Field label="Statement for the platform" hint="Include the amount, timing and what went wrong. You can send this only once.">
                    <textarea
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
                <h3>{trade.state==="adjudicating"?"Approved ruling":"Review the ruling"}</h3>
                {awarded?<DisputePayouts totals={awarded}/>:<strong>The signed ruling is saved.</strong>}
                {trade.state==="disputed"&&!signedRuling&&!rulingUsesBitcoin(trade,d)&&<p>
                  {needsRulingConsent?"You can approve this payment with the platform. The other trader's signature is not required.":`No signature is needed from you. The ${requiredRulingExecutor(trade,d)??d.approvers} can approve the payment with the platform.`}
                </p>}
                {needsRulingConsent&&(
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => void paidRenewal(undefined,"ruling")}
                    >
                      {d.bitcoinRecoveryRuling===d.ruling?.command.command_id&&d.bitcoinRecoveryRuling?"Approve payment via Ark":"Approve dispute payment"}
                    </Button>
                )}
                {signedRuling&&<p>{rulingUsesBitcoin(trade,d)?d.bitcoin?"Your approval for the unilateral exit is saved.":"You chose a unilateral exit. Review the fees to continue.":"Your approval for this ruling is saved."}</p>}
                {((d.bitcoinRecoveryRuling && d.bitcoinRecoveryRuling===d.ruling?.command.command_id) || rulingUsesBitcoin(trade)) && (openedBitcoin!==trade.id+d.ruling?.command.command_id ? <Button onClick={()=>setOpenedBitcoin(trade.id+d.ruling?.command.command_id)}>Review unilateral exit</Button> : renderBitcoinDispute?.({trade,execution:rulingSigner(trade,role)&&(!d.rulingSelection||rulingUsesBitcoin(trade))?{state,action:wallet.bitcoinDispute,onTrade}:undefined}))}
              </>
            )}
          </>}
          <ArbiterChat key={`${state.sessionActor}:${actor}:${trade.id}:${d.dispute.command.command_id}`}
            active={visible} reply={caseReply} closed={trade.state!=="disputed"||!!d.ruling||!!d.priorRuling}
            statementDue={!submittedStatement&&!statementExpired}
            canWait={!!submittedStatement&&!busy&&!failure&&!currentRenewal&&!renewalIssue}
            exchange={(after,message)=>wallet.caseChat(trade,after,message)}/>
        </section>
      )}
      {(conversation || d.dispute&&trade.state!=="resolved") && amounts}
      {!conversation && chatView && !chatReady && chatError && !securing && !membershipBlocked && <Notice tone="caution" role="status">{chatError}</Notice>}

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
      <Dialog open={!!confirmation} onClose={()=>{if(!busy)setConfirmation(undefined);}}
        focusSelector={instructionsReview?"[data-dialog-heading]":undefined}
        title={closure?"Recover your locked funds?":reviewedSecure?"Secure trade?":financialReview?`Lock ${sats(String(reviewedAmount))} sats`:
          confirmation?.action==="paid"?"Confirm you sent the payment?":cancellation?(cancellation.penalty===confirmation?.lockedDeposit?"Cancel and forfeit your deposit?":"Cancel and pay a penalty?"):confirmation?.action==="return_cancelled"?"Return your locked funds?":confirmation?.action==="cancel"?"Request cancellation?":confirmation?.action==="refund"?"Agree to cancellation?":
          confirmation?.action==="accept_ruling"?"Approve dispute payment?":confirmation?.action==="release"?"Release Bitcoin?":confirmation?.action==="dispute"?"Open a dispute?":"Close this offer?"}
        footer={<div className="signing-review-actions">
          {priceChanged?<Button variant="primary" disabled={busy||rateLoading}
            onClick={()=>{if(!marketRate||rateError)refreshMatchPrice();else if(quote)ask("match");else setConfirmation(undefined);}}>
            {rateLoading?"Updating price…":rateError?"Retry price update":"Review current price"}
          </Button>:financialReview&&!reviewChanged&&needsFunds?fundButton:<Button variant="primary" disabled={busy||reviewChanged||!instructionsAccepted||!!financialReview&&(!fundingReady||(confirmation?.action==="match"?reviewedAmount:required)>BigInt(state.availableSats??"0"))}
            onClick={()=>{
              if(!confirmation||!instructionsAccepted)return;
              const status=currentReview.current(confirmation);
              if(status==="changed"){setConfirmation(undefined);return;}
              if(status==="reprice"){
                refreshMatchPrice();
                return;
              }
              setConfirmation(undefined);
              void run(confirmation);
            }}>
            {reviewedSecure?"Confirm and secure trade":financialReview?`Lock ${sats(String(reviewedAmount))} sats to escrow`:cancellation?`Cancel and pay ${sats(String(cancellation.penalty))} sats`:closure||confirmation?.action==="return_cancelled"?"Return my funds":confirmation?.action==="cancel"?"Ask to cancel":confirmation?.action==="paid"?"Confirm payment sent":confirmation?.action==="accept_ruling"?"Confirm dispute payment":confirmation?.action==="release"?"Confirm payment and release":confirmation?.action==="dispute"?"Open dispute":confirmation?.action==="withdraw"?"Close offer":"Agree and return funds"}
          </Button>}
          <Button variant="quiet" onClick={()=>setConfirmation(undefined)}>Back to trade</Button>
        </div>}>
        <div className="form-stack trade-signing-review">
          {priceChanged&&<p role="status">{rateError||"This price has expired. Review the current amount before locking funds."}</p>}
          {confirmation&&<TradeSigningReview {...confirmation}/>}
          {financialReview?<>
            {financialReview.action==="publish"&&saleReserve&&<p>Your unlocked wallet can fund up to {sats(saleReserve)} sats for this listing only. You approve any increase and confirm payment before release.</p>}
            {reviewedSecure&&<p>Lock {sats(String(reviewedAmount))} sats from your wallet together with your existing {sats(String(financialReview.lockedDeposit))}-sat deposit in escrow.</p>}
            {financialReview.action==="match"&&financialReview.trade.maker_role==="buyer"&&<p>You lock {sats(financialReview.trade.principal_sats)} sats for the sale and a {sats(financialReview.trade.taker_bond_sats)}-sat deposit together in escrow.</p>}
            {financialReview.action==="match"&&(
              <PersonaChoice appearance={financialReview.choice.appearance} disabled={busy||!!actionError} onChange={appearance=>{
                setCandidateAppearance(appearance);
                setConfirmation(review=>review?.action==="match"?{...review,choice:{...review.choice,appearance}}:review);
              }}/>
            )}

            {financialReview.action==="publish"&&<dl className="value-list" aria-label="Offer to publish">
              <div><dt>{financialReview.trade.maker_role==="buyer"?"Buy Bitcoin for":"Sell Bitcoin for"}</dt>
                <dd>{fiat(financialReview.terms.minimumFiat,financialReview.trade.fiat_currency)}{financialReview.terms.minimumFiat!==financialReview.trade.maximum_fiat_minor?`–${fiat(financialReview.trade.maximum_fiat_minor!,financialReview.trade.fiat_currency)}`:""} {financialReview.trade.fiat_currency}</dd>
              </div>
              {financialReview.terms.paymentOptions.map(option=><div key={option.method}>
                <dt>{paymentMethod(option.method)?.name??option.method}</dt>
                <dd>{formatWindow(option.seconds)}{option.chatSeconds&&option.chatSeconds!==option.seconds&&` · Chat ${formatWindow(option.chatSeconds)}`}</dd>
              </div>)}
            </dl>}
            {financialReview.action==="match"&&<>
              <dl className="value-list" aria-label="Offer to accept">
                {financialReview.trade.maker_role==="seller"&&<div><dt>You buy</dt><dd>{sats(financialReview.trade.principal_sats)} sats</dd></div>}
                <div><dt>{paymentMethod(financialReview.choice.method)?.name??financialReview.choice.method}</dt>
                  <dd>{fiat(financialReview.trade.fiat_minor,financialReview.trade.fiat_currency)} {financialReview.trade.fiat_currency}</dd>
                </div>
                {reviewFee}
              </dl>
              <div className="help-label">
                <span>Payment window · {formatWindow(reviewedOption?.seconds??0)}
                  {reviewedOption?.chatSeconds&&reviewedOption.chatSeconds!==reviewedOption.seconds&&` · Chat closes after ${formatWindow(reviewedOption.chatSeconds)}`}
                </span>
                <HelpTip label="payment window">The window starts when escrow is ready. The buyer must pay and the seller must confirm receipt before it ends.</HelpTip>
              </div>
            </>}
            <Disclosure title="Trade terms">
              {financialReview.trade.economics&&<p>Deposit · {percentText(reviewedEconomics.depositBps)}%. If you cancel early{financialReview.action!=="match"?" or miss the funding deadline":""}, the penalty is {percentText(reviewedEconomics.slashBps)}% of your matched deposit. The other trader receives {percentText(10000-reviewedEconomics.slashPlatformBps)}% of the penalty and the platform receives {percentText(reviewedEconomics.slashPlatformBps)}%.</p>}
              {financialReview.action!=="match"&&<dl className="value-list">
                <div><dt>Funding window after match</dt><dd>{formatWindow(financialReview.terms.directFunding.fundingWindow)}</dd></div>
                {reviewFee}
              </dl>}
              {financialReview.action==="match"&&<>

                {financialReview.terms.acceptedRate&&<p>Rate on acceptance: {exchangeRateLabel(financialReview.terms.acceptedRate,financialReview.terms.premiumBps)} · {premiumLabel(financialReview.terms.premiumBps)} · {new Date(financialReview.terms.acceptedRate.as_of).toLocaleTimeString()}.</p>}
                <p>Your wallet locks these funds before the match. You can recover them in full if someone else accepts first or the maker misses the funding deadline.</p>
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
          </>:closure?<>
            <p>The maker missed the funding deadline. Confirm to recover your full contribution.</p>
            <dl className="value-list">
              <div><dt>Your contribution returned</dt><dd>{sats(String(closure.ownReturn))} sats</dd></div>
              <div><dt>Your share of the maker’s deposit</dt><dd>{sats(String(closure.compensation))} sats</dd></div>
            </dl>
            <p>{unlockAt&&unlockAt*1000>now
              ?<>The maker’s deposit unlocks {timeLeft(unlockAt,now)} (<time dateTime={new Date(unlockAt*1000).toISOString()}>{new Date(unlockAt*1000).toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"})}</time>). </>
              :unlockAt?"The maker’s deposit is already unlocked. ":""}Your share appears in your wallet once the Ark provider confirms the payout.</p>
          </>:cancellation?<>
            <p>Cancel before payment is ready and pay a {sats(String(cancellation.penalty))}-sat penalty. This cannot be undone.</p>
            <p>The other trader receives {sats(String(cancellation.compensation))} sats and the platform receives {sats(String(cancellation.platformFee))} sats.</p>
          </>:confirmation?.action==="return_cancelled"?<>
            <p>Return your contribution without a fee. The other trader's compensation payment is separate.</p>
          </>:confirmation?.action==="dispute"?
            <ul className="dialog-consequences">
              <li>Each trader has 24 hours to submit one statement. Missing the deadline puts your payout at risk.</li>
              <li>Trade chat closes. You can share the full saved chat or no chat. Private messages to the arbiter don’t count as your statement.</li>
              <li>Arket sets both payouts and its dispute fee from escrow. Neither trader is guaranteed a payout. No separate trade fee applies.</li>
            </ul>
          :confirmation?.action==="paid"?<>
            <p>Confirm you sent {fiat(confirmation.trade.fiat_minor,confirmation.trade.fiat_currency)} {confirmation.trade.fiat_currency} to the seller via {paymentMethod(confirmation.terms.paymentMethod)?.name??confirmation.terms.paymentMethod}.</p>
            <div className="help-label">
              <span>The Bitcoin stays in escrow until release.</span>
              <HelpTip label="payout approval">You authorize the seller and Arket’s arbitrator to release the same payout after escrow renewal without you signing again. Amounts and destinations stay fixed.</HelpTip>
            </div>
            {confirmation.buyerPayout!==undefined&&<dl className="value-list">
              <div><dt>Total after fees (includes deposit)</dt><dd>{sats(String(confirmation.buyerPayout))} sats</dd></div>
              <div><dt>Fee taken from your deposit</dt><dd>{sats(String(confirmation.fee))} sats</dd></div>
            </dl>}
          </>:confirmation?.action==="withdraw"?<p>Close this offer and return your locked deposit. No fee.</p>
          :confirmation?.action==="cancel"?<p>If you both agree, each trader gets their locked funds back without a fee or penalty. {confirmation.trade.state==="payment_sent"&&"The buyer reported payment. Don’t cancel while a transfer is pending. "}{!chatReadOnly&&"You can keep using chat."}</p>
          :confirmation?.action==="release"?<>
            <p>Only release Bitcoin after you’ve received {fiat(confirmation.trade.fiat_minor,confirmation.trade.fiat_currency)} {confirmation.trade.fiat_currency} via {paymentMethod(confirmation.terms.paymentMethod)?.name??confirmation.terms.paymentMethod}.</p>
            {confirmation.terms.readinessProof&&!confirmation.terms.payout&&confirmation.terms.paymentReport&&<p>Arket’s arbitrator co-signs the buyer’s approved payout with you and the Ark provider.</p>}
          </>
          :confirmation?.action==="refund"?<p>Return each trader’s locked funds without a fee or penalty. Agree only if no payment is owed.</p>:null}
          {reviewChanged&&<Notice tone="caution">{cancellation&&makerTimeoutAvailable
            ?"The maker missed the deadline. Go back to review your full return without a penalty."
            :"This trade changed. Close this review and check the updated terms."}</Notice>}

        </div>
      </Dialog>
    </>
  );
}
