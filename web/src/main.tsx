import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useCallback,
  useRef,
} from "react";
import { useMarket } from "./trade/useMarket";
import { MarketTraders } from "./trade/MarketTraders";
import { TradeUpdates } from "./trade/TradeUpdates";
import { wallet } from "./wallet/client";
import { WalletPanel, type SettingsSection } from "./wallet/WalletPanel";
const WalletActivity = lazy(() => import("./wallet/WalletActivity").then(module=>({default:module.WalletActivity})));
import { Persona } from "./ui/Persona";
import { sats, type Trade } from "./protocol";
import { HelpMenu } from "./help/HelpMenu";
import {
  Home,
  ArrowLeftRight,
  Clock3,
  Handshake,
  Settings,
  Lock,
  Plus,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button, Tabs, Empty } from "./ui/controls";
import {feedbackCue} from "./ui/feedback";
import {tradeChats} from "./trade/trade-chat";
import {type OfferTerms} from "./trade/catalog";
import type {OfferReviewRequest} from "./trade/TradeRoom";
const OfferWizard=lazy(()=>import("./trade/OfferWizard").then(module=>({default:module.OfferWizard})));
const BitcoinDispute=lazy(()=>import("./wallet/BitcoinDispute").then(module=>({default:module.BitcoinDispute})));
import {BackupIndicator} from "./wallet/BackupStatus";
const loadTradeRoom=()=>import("./trade/TradeRoom");
const TradeRoom=lazy(()=>loadTradeRoom().then(module=>({default:module.TradeRoom})));
import { TradeNavigation, TradeOpening } from "./trade/TradeNavigation";
import {MarketOffers,OwnedOffers,TradeList,isOffer,ownOffer,wasPublished,useOfferAvailability,defaultMarketFilter,type MarketFilter} from "./trade/TradeLists";
import { timings } from "./wallet/timings";
import { closedTrade, currentFeedback, tradeStatus } from "./trade/view";
import {mobileShell,desktopShell} from "./installed";
import {DesktopActions} from "./ui/DesktopActions";
import {forgetPlace,returnTrade,savedPlace} from "./trade/mobile-return";
import {marketRates} from "./trade/client";
import {participantRole, readTradeDetails} from "./trade/lifecycle";
import {currentFunding,type FundingRequest} from "./trade/funding-request";
import {AppHeader} from "./ui/AppHeader";
import "./ui/session.css";

// Keep the label and hit area still while the new icon settles.
function animateNavIcon(button: HTMLButtonElement) {
  const icon = button.querySelector("svg");
  const previous = button.parentElement?.querySelector("[aria-current]");
  if (!icon || previous === button || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const direction = previous && previous.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_PRECEDING ? 1 : -1;
  icon.animate([
    { transform: `translate(${direction * 4}px, 1px) scale(.94)` },
    { transform: `translate(${-direction * .6}px, -.5px) scale(1.035)`, offset: .64 },
    { transform: "none" },
  ], { duration: 260, easing: "cubic-bezier(.22,.69,.28,1)" });
}

export default function Session({identity,online,hideHomeAmounts,onToggleAmounts,dismissRestore}:{
  identity:import("./wallet/types").WalletState;online:boolean;hideHomeAmounts:boolean;
  onToggleAmounts:()=>void;dismissRestore?:()=>void;
}) {
  const [marketFilter,setMarketFilter]=useState<MarketFilter>(defaultMarketFilter);
  const [settingsSection,setSettingsSection]=useState<SettingsSection>("menu");
  const sessionRef=useRef(identity.sessionActor);sessionRef.current=identity.sessionActor;
  type Page="Home"|"Market"|"Trades"|"Activity"|"Settings";
  type Route={page:Page;trade?:string;fromMarket?:boolean};
  type Destination=Route&{account:string};
  const [destination,setDestination]=useState<Route>({page:"Home"});
  const {page}=destination;
  const chats=useMemo(tradeChats,[identity.sessionActor,identity.accountID]);
  const readMarketRate=useMemo(()=>marketRates(),[identity.sessionActor]);
  const tradeVisible=page==="Trades"&&!!destination.trade;
  // The shell opens after Tor bootstrap. Market reads wait for relay readiness.
  const torRoute=identity.torRoute;
  const torStarting=torRoute==="idle"||torRoute==="connecting"||torRoute==="retrying";
  const market = useMarket(
    identity.sessionActor,
    identity.recoveryRevision,
    tradeVisible,
    true,
    !torStarting,
  );
  // Apply a verified receipt before painting the end of its progress. The
  // open room must not briefly revert to the first step of the old draft.
  useLayoutEffect(()=>{
    const result=identity.tradeProgress?.trade;
    if(result)market.upsert(result);
  },[identity.sessionActor,identity.tradeProgress?.trade]);
  const updatesConnected = online && market.connected;
  const quiet=market.ownReady&&market.connected&&!market.checking&&!market.pages.active.next&&
    !market.error&&!market.pendingAvailability.length&&!identity.tradeProgress?.pending&&
    !identity.financialRecovery?.pending&&
    market.trades.every(trade=>trade.state==="draft"||trade.state==="paused");
  useEffect(()=>{wallet.restWhenHidden(quiet);},[quiet]);
  const scrolls = useRef({ Home: 0, Market: 0, Trades: 0, Activity: 0, Settings: 0 });
  const content = useRef<HTMLElement>(null),
    focusContent = useRef(false);
  // A late async continuation must not save or compare a stale route.
  const destinationRef=useRef(destination);
  const navigationVersion=useRef(0);
  const returnTo=useRef<Destination|undefined>(mobileShell?undefined:window.history.state?.walletDestination);
  const restoredSession=useRef<string|undefined>(undefined);
  const cachedDestination=market.activityTrades.find(trade=>trade.id===returnTo.current?.trade);
  function setPage(next: Page, trade?: string|null, fromMarket = false) {
    navigationVersion.current++;
    const previous=destinationRef.current;
    const nextTrade=trade===undefined?previous.trade:trade;
    const destination:Route={page:next,fromMarket,...(nextTrade?{trade:nextTrade}:{})};
    if(identity.accountID){
      restoredSession.current=identity.sessionActor;
      if(mobileShell&&(next!=="Trades"||!nextTrade||returnTo.current?.trade&&returnTo.current.trade!==nextTrade))forgetPlace();
      returnTo.current={account:identity.accountID,page:next,...(next==="Trades"&&nextTrade?{trade:nextTrade}:{})};
      if(!mobileShell)try{window.history.replaceState({...window.history.state,walletDestination:returnTo.current},"");}catch{}
    }
    if ((next==="Market"||next==="Trades"||next==="Activity")&&market.connectionError&&!market.checking) market.reconnect();
    if(next!==previous.page){
      scrolls.current[previous.page]=window.scrollY;
      focusContent.current=true;
    }
    destinationRef.current=destination;
    setDestination(destination);
  }
  // The sidebar and header open Settings on its default section; a prompt that
  // needs a specific control passes that section, so it is never left off-screen.
  function openSettingsScreen(section: SettingsSection = "menu") {
    scrolls.current.Settings=0;
    focusContent.current=true;
    setSettingsSection(section);
    setPage("Settings");
  }
  const [funding,setFunding]=useState<FundingRequest>();
  const [preferredMethod,setPreferredMethod]=useState<string>();
  const [offerReview,setOfferReview]=useState<OfferReviewRequest>();
  const availability=useOfferAvailability(wallet,market.upsert,identity.sessionActor,market.pendingAvailability);
  const [activityView, setActivityView] = useState<"history" | "wallet">("history");
  const [offerDialog, setOfferDialog] = useState(false),[offerDraft,setOfferDraft]=useState(0);
  const [offerOpened,setOfferOpened]=useState(false);
  const [offerRevision,setOfferRevision]=useState<{trade:Trade;terms:OfferTerms;review:boolean;discarded?:boolean}>();
  const creatingOffer=useRef(false);
  function reviseOffer(trade:Trade,changes?:Partial<Pick<OfferTerms,"publicDuration"|"paymentOptions">>){
    if(creatingOffer.current){setOfferDialog(true);return;}
    const d=readTradeDetails(trade);
    setOfferRevision({trade,review:!!changes,terms:{
      economics:trade.economics,role:trade.maker_role,principal:trade.maximum_sats!,minimum:trade.minimum_sats!,
      fiat:trade.maximum_fiat_minor!,minimumFiat:d.minimumFiat,currency:trade.fiat_currency,
      paymentOptions:d.paymentOptions,publicDuration:d.publicDuration,
      appearance:d.maker.appearance??"",rate:d.rate,premiumBps:d.premiumBps,
      swift:d.swift,reserve:d.reserve,fundingWindow:d.directFunding.fundingWindow,autoPairSellerMaxSats:d.directFunding.autoPairSellerMaxSats,
      contractDescription:d.contractDescription,...changes,
    }});
    setCreateError("");setOfferDraft(n=>n+1);setOfferOpened(true);setOfferDialog(true);
  }
  function openOffer(){
    if(creatingOffer.current){setOfferDialog(true);return;}
    if(market.connectionError&&!market.checking)market.reconnect();
    if(offerRevision&&!offerRevision.discarded){
      setCreateError("");
      setOfferDraft(n=>n+1);
      setOfferRevision(undefined);
    }
    setOfferOpened(true);
    setOfferDialog(true);
  }
  useLayoutEffect(()=>()=>{
    sessionRef.current=undefined;
    navigationVersion.current++;
    wallet.restWhenHidden(false);
  },[]);
  const [creating, setCreating] = useState(false),
    [createError, setCreateError] = useState("");
  const readPolicy=useCallback((refresh=false)=>{
    if(refresh)setCreateError("");
    return wallet.offerPolicy(refresh);
  },[]);
  async function createOffer(terms:OfferTerms,reviewDeposit:boolean) {
    if(creatingOffer.current)return;
    creatingOffer.current=true;
    feedbackCue("commit");
    const session=identity.sessionActor,navigation=navigationVersion.current;
    setCreating(true);setCreateError("");
    void loadTradeRoom().catch(()=>{});
    try {
      await wallet.prepareMarketplace();
      if(sessionRef.current!==session)return;
      if(offerRevision){
        const {verifyRate}=await import("./trade/rates");
        if(sessionRef.current!==session)return;
        verifyRate(terms.rate,readTradeDetails(offerRevision.trade).arbiter,true);
      }
      if(offerRevision&&!offerRevision.discarded){
        const result=await wallet.tradeAction({trade:offerRevision.trade,action:"discard"});
        if(sessionRef.current!==session)return;
        if(result.trade)market.upsert(result.trade);
        if(result.availabilityFailure||!result.trade||!readTradeDetails(result.trade).discardedAt)
          throw new Error(result.availabilityFailure??"Couldn’t confirm the original draft was closed. Try again.");
        setOfferRevision({...offerRevision,discarded:true});
      }
      const reply=await wallet.tradeStart(terms);
      if(reply.trade&&sessionRef.current===session){
        market.rememberActor(reply.trade.id,reply.trade.maker);
        market.upsert(reply.trade);
        setOfferDialog(false);
        setOfferRevision(undefined);
        setOfferDraft(n=>n+1);
        if(navigationVersion.current===navigation){
          openTrade(reply.trade);
          if(reviewDeposit)setOfferReview({trade:reply.trade,action:"publish"});
        }
      }
    }catch(e){
      if(sessionRef.current===session){
        setCreateError(e instanceof Error?e.message:"Could not prepare the offer.");
        feedbackCue("reject");
      }
    }
    finally{creatingOffer.current=false;setCreating(false);}
  }
  function focusTrade() {
    requestAnimationFrame(() => {
      const panel = document.querySelector<HTMLElement>("[data-trade-panel]");
      if (!panel?.getClientRects().length) return;
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: "start", behavior: "instant" });
    });
  }
  function openTrade(value: Trade, method?:string, fromMarket = false) {
    if(!value.details)void loadTradeRoom().catch(()=>{});
    setPreferredMethod(method);
    market.select(value);
    setPage("Trades",value.id,fromMarket);
    setOfferReview(undefined);
    focusTrade();
  }
  async function openTradeUpdate(event:import("./trade/update-view").TradeDestination,current:()=>boolean){
    // An explicit tap wins over any saved screen still loading at unlock.
    // A later navigation or session change must still cancel this read.
    const navigation=++navigationVersion.current,session=identity.sessionActor;
    restoredSession.current=session;
    const trade=await market.readSavedTrade(event);
    if(current()&&sessionRef.current===session&&navigationVersion.current===navigation&&!document.querySelector("dialog[open]")){
      openTrade(trade);
      if("seq" in event)market.updates.mark(event);
    }
  }
  useEffect(()=>{
    const session=identity.sessionActor,destination=returnTo.current;
    if(!session||restoredSession.current===session)return;
    if(mobileShell&&!destination&&identity.accountID){
      const place=savedPlace();
      if(place){
        const match=returnTrade(identity.accountID,market.activityTrades,place);
        if(match&&market.ownActor(match)){openTrade(match);return;}
        if(!market.ownReady||market.checking)return;
        forgetPlace();
      }
    }
    if(!destination||destination.account!==identity.accountID){
      restoredSession.current=session;
      if(destination)setPage("Home",null);
      return;
    }
    if(!destination.trade){
      restoredSession.current=session;
      if(["Home","Market","Trades","Activity","Settings"].includes(destination.page))setPage(destination.page,null);
      return;
    }
    if(cachedDestination?.id===destination.trade){
      openTrade(cachedDestination);
      return;
    }
    if(!market.ready)return;
    restoredSession.current=session;
    const navigation=navigationVersion.current;
    void market.readSavedTrade({trade_id:destination.trade}).then(trade=>{
      if(sessionRef.current===session&&navigationVersion.current===navigation)openTrade(trade);
    }).catch(()=>{
      if(sessionRef.current===session&&navigationVersion.current===navigation)setPage("Trades",null);
    });
  },[identity.accountID,identity.sessionActor,cachedDestination,market.ready,market.activityTrades,market.ownActor,market.ownReady,market.checking]);
  const trade = market.selected;
  const showTrade = tradeVisible && trade?.id===destination.trade;
  const participant = trade && participantRole(trade, market.ownActor(trade));
  // A public review keeps the book mounted until the viewer joins the trade.
  const marketReview = showTrade && destination.fromMarket && trade && !(trade.taker && participant);
  const returnOffer = useRef<string | undefined>(undefined);
  function closeTrade() {
    if (marketReview) returnOffer.current = trade.id;
    setPage(marketReview ? "Market" : "Trades", null);
  }
  const roomNavigation=showTrade?{onBack:closeTrade,offline:!online,backLabel:marketReview?"Back to Market":"Back to your trades"}:undefined;
  const openingHeader=roomNavigation&&trade&&<TradeNavigation {...roomNavigation} trade={trade} actor={market.ownActor(trade)}
    take={marketReview&&preferredMethod&&trade.maker!==market.ownActor(trade)?{method:preferredMethod}:undefined}/>;
  const fundingHere=funding&&showTrade&&trade?currentFunding(funding,trade,market.ownActor(trade),identity.sessionActor):undefined;
  useLayoutEffect(()=>{if(funding&&!fundingHere)setFunding(undefined);},[funding,fundingHere]);
  const receivingForTrade=fundingHere?.phase==="receiving"?fundingHere:undefined;
  const route = page;
  const walletView = route === "Activity" && activityView === "wallet";
  useLayoutEffect(() => {
    // User navigation moves keyboard context; balance/history hints never do.
    // Unlock replaces onboarding while the route can still be "Home".
    if (focusContent.current) {
      const row = route === "Market" && returnOffer.current
        ? content.current?.querySelector<HTMLButtonElement>(`[data-offer-id="${CSS.escape(returnOffer.current)}"] .market-row`)
        : null;
      returnOffer.current = undefined;
      (row ?? content.current)?.focus({ preventScroll: true });
      focusContent.current = false;
    }
    window.scrollTo(0, scrolls.current[route]);
  }, [route, settingsSection]);
  // The Trades page owns live contracts; Activity keeps only their history.
  const tradesRoute = route === "Trades";
  const tradeView = tradesRoute ? "active" : "history";
  const marketRoute=route==="Market"||tradesRoute||route==="Activity"&&!walletView;
  const marketProblem=marketRoute&&(!online||!!market.connectionError);
  const viewingOffers=route==="Market"||marketReview;
  const marketReadError=online&&marketRoute&&!marketProblem?(viewingOffers?market.publicError:market.privateError):"";
  const activityPage = market.pages[tradeView];
  useEffect(() => {
    if (
      route === "Activity" &&
      activityView === "history" &&
      market.ownReady &&
      !market.pages.history.loaded
    )
      void market.more("history");
  }, [route, activityView, market.ownReady, market.pages.history.loaded]);
  const { tradesInProgress, ownedOffers, publicOffers } = useMemo(() => {
    const tradesInProgress = market.trades.filter(trade => !isOffer(trade));
    const ownedOffers = market.trades.filter(trade => ownOffer(trade, market.ownActor(trade)));
    return { tradesInProgress, ownedOffers, publicOffers: ownedOffers.filter(wasPublished) };
  }, [market.trades, market.ownActor]);
  const tradesCount = tradesInProgress.length + publicOffers.length;
  // The room stays mounted during navigation. Link back to its live action
  // without counting a submitted take or draft as a confirmed trade.
  const progress = trade && !tradeVisible && (route === "Home" || route === "Market" || tradesRoute)
    ? currentFeedback(trade, identity, !!participant) : undefined;
  const pendingOffer = trade && progress?.pending && !progress.takeRecovery &&
    (progress.intent === "match" || progress.intent === "publish" && trade.state === "draft" && !tradesRoute) && (
      <div className="wallet-security-line" role="status">
        <span>{progress.stage}</span>
        <Button variant="quiet" onClick={()=>openTrade(trade,preferredMethod,progress.intent==="match")}>View progress</Button>
      </div>
    );
  // A matched seller already has a row. Replace its prompt while the wallet
  // funds the sale, leaving the actual deadline and reminders untouched.
  const priorities = progress?.pending && progress.intent === "secure" && progress.funding &&
    trade?.state === "matched" && participant === "seller" && trade.maker_role === "seller"
    ? new Map(market.priorities).set(trade.id, {rank:5, label:progress.stage})
    : market.priorities;
  const nav: { name: Page; label?: string; icon: LucideIcon; count?: string }[] = [
    { name: "Home", icon: Home },
    { name: "Market", icon: ArrowLeftRight },
    {
      name: "Trades",
      label: "Your trades",
      icon: Handshake,
      count: tradesCount ? `${tradesCount}${market.pages.active.next ? "+" : ""}` : undefined,
    },
    { name: "Activity", icon: Clock3 },
    { name: "Settings", icon: Settings },
  ];
  const walletTimingsJson = useMemo(
    () => JSON.stringify(identity.timings ?? {}),
    [identity.timings],
  );
  const restoringTrades =
    !!identity.marketRecoveryRequired && identity.preparation?.phase !== "paused";
  const ownTradesReady = !restoringTrades && market.ownReady;
  const activePage = {
    ...market.pages.active,
    loaded: !restoringTrades && market.pages.active.loaded,
    loading: restoringTrades || market.checking || market.pages.active.loading,
  };
  return (
    <div
      className="app-shell is-unlocked"
      data-application
      data-diagnostic-page={page}
      data-coordinator-connected={updatesConnected}
      data-owned-trades-ready={ownTradesReady&&market.pages.active.loaded&&!market.checking&&!market.error}
      data-wallet-timings={walletTimingsJson}
      data-ui-timings={JSON.stringify(timings)}
      data-covered-sats={identity.exitRecovery?.coveredSats ?? "0"}
    >
      {import.meta.env.MODE==="native"&&desktopShell&&<DesktopActions unlocked attention={market.updates.hasUnread||Array.from(market.priorities.values()).some(item=>item.rank<3)}
        navigate={next=>next==="Settings"?openSettingsScreen():setPage(next)}/>}
      <AppHeader online={online} torRoute={torRoute} onHome={()=>setPage("Home")}>
        <BackupIndicator status={identity.backupSync} admitted={!identity.marketRecoveryRequired} tradePending={identity.tradeProgress?.pending} onRetry={()=>{void wallet.retryBackups().catch(()=>{});}} onDetails={()=>openSettingsScreen("recovery")}/>
        <TradeUpdates key={identity.sessionActor} {...market.updates} onOpen={openTradeUpdate}/>
        <Button
          variant="quiet"
          className="icon-button wallet-lock"
          aria-label="Lock wallet"
          title="Lock wallet"
          onClick={() => wallet.lock()}
        >
          <Lock aria-hidden="true" /><span>Lock</span>
        </Button>
      </AppHeader>
      <aside className="shell-sidebar">
        <nav aria-label="Main navigation">
          {nav.map(({ name, label, icon: Icon, count }) => (
            <button
              type="button"
              key={name}
              aria-label={label}
              aria-current={route === name ? "page" : undefined}
              onClick={event => {
                if (name === "Settings") openSettingsScreen();
                else setPage(name);
                animateNavIcon(event.currentTarget);
              }}
            >
              <Icon aria-hidden="true" />
              <span>{name}</span>
              {count ? <span className="nav-count" aria-hidden="true">{count}</span> : null}
            </button>
          ))}
        </nav>
        {/* One dot, no narration: the accessible name carries the state. */}
        <div className="sidebar-footnote">
          <HelpMenu above />
          <span
            className={`connection-dot ${(route==="Home"||route==="Settings"?identity.connected:updatesConnected) && online ? "is-connected" : ""}`}
            role="img"
            aria-label={
              !online
                ? "Offline"
                : route==="Home"||route==="Settings"
                  ? identity.connected ? "Wallet connected" : identity.preparation?.phase==="paused" ? "Wallet connection paused" : "Opening wallet"
                  : updatesConnected ? "Updates connected" : "Connecting to updates"
            }
          />
        </div>
      </aside>
      <main
        id="main-content"
        ref={content}
        tabIndex={-1}
        aria-label={tradesRoute ? "Your trades" : route}
        className={route === "Home" ? "shell-content shell-content-home" : "shell-content"}
      >
        {(online?marketProblem:!showTrade) && (
          <div className="wallet-security-line" role="status">
            <span>{online?"Trade updates are temporarily unavailable.":marketRoute?"You’re offline. Showing saved records.":"You’re offline."}</span>
            {online&&<Button variant="quiet" disabled={market.checking} onClick={market.reconnect}>Retry connection</Button>}
          </div>
        )}
        {marketReadError && (
          <div className="wallet-security-line" role="status">
            <span>{marketReadError}</span>
            <Button variant="quiet" disabled={market.checking} onClick={market.reconnect}>{viewingOffers?"Retry offers":"Retry saved trades"}</Button>
          </div>
        )}
        <div hidden={route !== "Home" && route !== "Settings"&&!receivingForTrade}>
          <WalletPanel key={identity.accountID}
            state={identity} online={online}
            hideAmounts={hideHomeAmounts}
            onToggleAmounts={onToggleAmounts}
            dismissRestore={dismissRestore}
            onWallet={()=>setPage("Home",null)}
            view={route === "Home"?"wallet":route === "Settings"?"settings":undefined}
            topUp={receivingForTrade} onTopUp={setFunding}
            settingsSection={settingsSection} onSettings={openSettingsScreen}
            onBrowse={()=>{setMarketFilter(defaultMarketFilter);setPage("Market");}}
            onMarket={direction => {setMarketFilter(filter=>({...filter,direction}));setPage("Market");}}
            onCreateOffer={openOffer} draftPending={!!creating}
            priorities={priorities}
            pendingOffer={pendingOffer}
            liveTrades={route === "Home" ? tradesInProgress.slice(0, 5) : []}
            publicOffers={route === "Home" ? publicOffers.slice(0, 5) : []}
            actorFor={market.ownActor}
            onOpenTrade={openTrade}
            pendingTrade={market.activityTrades.find(trade=>trade.id===identity.financialRecovery?.pending?.tradeID)}
            onAllTrades={() => setPage("Trades",null)}
          />
        </div>
        <div hidden={route !== "Market" && route !== "Trades" && route !== "Activity" && route!=="Home"}>
          <header className="page-title trade-page-title" data-market={route==="Market"||undefined} hidden={route!=="Market"&&!(tradesRoute&&!showTrade)}>
            <h1>{tradesRoute?"Your trades":"Buy & sell Bitcoin"}</h1>
            {(route === "Market"||tradesRoute&&!showTrade) && (
              <Button variant={route==="Market"?"secondary":"primary"} onClick={openOffer}>
                {route==="Market" && <MarketTraders/>}
                <span><Plus aria-hidden="true" />{creating?"Open pending offer":"Create offer"}</span>
              </Button>
            )}
          </header>
          {route === "Activity" && (
            <Tabs
              label="Activity view"
              value={activityView}
              items={[
                { value: "history", label: "Trade history" },
                { value: "wallet", label: "Wallet payments" },
              ]}
              onChange={(next) => setActivityView(next)}
            />
          )}
          <Suspense fallback={null}><WalletActivity
            key={identity.accountID}
            state={identity}
            trades={market.activityTrades} actorFor={market.ownActor}
            onTrade={id=>{const saved=market.activityTrades.find(trade=>trade.id===id);if(saved)openTrade(saved);}}
            visible={(walletView||route==="Home")}
            hideSplashAmount={route==="Home" && hideHomeAmounts}
            list={walletView}
            openWallet={() => setPage("Home")}
            onSettings={()=>openSettingsScreen("recovery")}
          /></Suspense>
          <div
            className="trade-workspace"
            hidden={walletView||route==="Home"}
          >
            <div className="trade-index-host" hidden={showTrade}>
              {route !== "Home" && pendingOffer}
              {route==="Market"||marketReview?<MarketOffers readRate={route==="Market"?readMarketRate:undefined} filter={marketFilter} onFilter={setMarketFilter} trades={market.listings} actorFor={market.ownActor}
                onOpen={(offer,method)=>openTrade(offer,method,true)} page={market.pages.market}
                onMore={()=>void market.more("market")}
                onOwnOffers={ownedOffers.length||activePage.next?()=>setPage("Trades",null):undefined}/>:
                tradesRoute?<div className="trades-sections">

                  {!restoringTrades && tradesInProgress.length > 0 &&
                    <TradeList trades={tradesInProgress} priorities={priorities} actorFor={market.ownActor} onOpen={openTrade}
                      page={activePage} onMore={()=>void market.more("active")} showContinuation={false}/>}
                  <OwnedOffers trades={restoringTrades?[]:market.trades} tradeFeedback={identity.tradeFeedback} actorFor={market.ownActor} onOpen={openTrade}
                    onClose={(trade,action)=>{openTrade(trade);setOfferReview({trade,action:action??"withdraw"});}} availability={availability}
                    page={activePage} onMore={()=>void market.more("active")} showEmpty={!tradesInProgress.length}/>
                </div>:
                route==="Activity"&&<TradeList trades={restoringTrades?[]:market.history}
                  actorFor={market.ownActor} onOpen={openTrade} history
                  page={activityPage}
                  onMore={()=>void market.more(tradeView)} emptyAction={<Button onClick={()=>setPage("Market")}>Browse offers</Button>}/>}
            </div>
            <aside
              className="trade-detail"
              data-trade-panel
              tabIndex={-1}
              aria-label="Trade room"
              hidden={!showTrade}
            >
              {(!trade?.details||market.openingTrade===trade.id)&&openingHeader}
              {!trade || !showTrade && closedTrade(trade,market.ownActor(trade)) ? null : market.openingTrade === trade.id ? (
                <TradeOpening offer={!!trade.listing_display}/>
              ) : trade.details ? (
                <Suspense fallback={<>{openingHeader}<TradeOpening offer={!!marketReview}/></>}><TradeRoom
                  navigation={roomNavigation}
                  key={`${identity.sessionActor}:${trade.id}`}
                  wallet={wallet}
                  availability={availability}
                  available={!!market.ownActor(trade)&&trade.maker===market.ownActor(trade)||market.listingAvailable(trade.id)}
                  preferredMethod={preferredMethod}
                  offerReview={offerReview}
                  renderBitcoinDispute={props=><Suspense fallback={null}><BitcoinDispute key={readTradeDetails(trade).ruling?.command.command_id} {...props}/></Suspense>}
                  readRate={readMarketRate}
                  trade={trade}
                  receivedAt={market.selectedReceivedAt}
                  confirmed={market.selectedConfirmed}
                  state={identity}
                  ownActor={market.ownActor(trade)}
                  visible={showTrade}
                  connectionProblem={marketProblem}
                  chatRevision={market.chatRevision}
                  caseReply={market.caseReply}
                  chats={chats}
                  onTrade={market.upsert}
                  onEditOfferTiming={reviseOffer}
                  onActor={(actor) => market.rememberActor(trade.id, actor)}
                  funding={fundingHere} onFunding={setFunding}
                  onWallet={() => setPage("Home")}
                  onRecovery={()=>openSettingsScreen("recovery")}
                /></Suspense>
              ) : closedTrade(trade) ? (
                <div className="receipt">
                  <Persona publicKey={trade.maker} mood="serene" tint/>
                  <h2>{tradeStatus(trade)}</h2>
                  <strong className="amount-medium">
                    {sats(trade.principal_sats)}
                    <small> sats</small>
                  </strong>
                </div>
              ) : (
                <Empty
                  title="Trade details unavailable"
                  action={
                    <Button variant="secondary" onClick={market.reconnect}>
                      Reload trade
                    </Button>
                  }
                >
                  The platform hasn't returned the terms needed to continue.
                  Your saved records are retained.
                </Empty>
              )}
            </aside>
          </div>
        </div>
      </main>
      {offerOpened&&<Suspense fallback={<p role="status">Opening offer form…</p>}>
        <OfferWizard readRate={readMarketRate} readPolicy={readPolicy} revision={offerRevision} key={`${identity.accountID??"locked"}:${offerDraft}`} open={offerDialog}
          onClose={()=>{if(creatingOffer.current)navigationVersion.current++;setOfferDialog(false);}} account={identity.accountID}
          automaticSaleFunding={identity.automaticSaleFunding} presetStore={wallet.offerPresets} onPrepare={wallet.prepareTrade} onCreate={createOffer} creating={creating} error={createError}/>
      </Suspense>}

    </div>
  );
}
