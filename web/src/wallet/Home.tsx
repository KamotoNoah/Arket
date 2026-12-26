import { useLayoutEffect, useRef, type ReactNode } from "react";
import { BookOpen, ChevronRight, Eye, EyeOff, Plus, RefreshCw } from "lucide-react";
import { MarketArrow, marketArrowPress } from "../ui/MarketArrow";
import { sats, type Trade } from "../protocol";
import type { Attention } from "../trade/attention";
import { TradeListRow } from "../trade/TradeLists";
import { Button, HelpTip } from "../ui/controls";
import type { WalletState } from "./types";

export function HomeBalance({
  state, online, hideAmounts, onToggle, onRetry, tradePending, children,
}: {
  state: WalletState;
  online: boolean;
  hideAmounts: boolean;
  onToggle: () => void;
  onRetry: () => void;
  tradePending: boolean;
  children: ReactNode;
}) {
  const { renewalSats, receiving, conversion, availableSats } = state;
  const total = state.totalSats ?? availableSats;
  const unverified = !state.connected || !online;
  // A background balance read can fail after opening finished. No new
  // preparation is running in that case, so offer a retry in the same spot.
  const retry = online && !state.connected && state.preparation?.phase === "ready";
  const checking = online && !retry && (!state.connected || total === undefined) && state.preparation?.phase !== "paused";
  const recovering = state.discoveryRequired || state.marketRecoveryRequired;
  const showTotal = recovering || state.ordinaryCheckNeeded || availableSats === undefined;
  const balance = showTotal ? total : availableSats;
  const renewal = renewalSats && renewalSats !== "0";
  const incoming = BigInt(receiving?.pendingSats ?? "0") > 0n;
  const savedConversion = conversion?.phase === "paused" && conversion.id && !incoming;
  const note = state.discoveryRequired
    ? "This balance may be incomplete until discovery finishes."
    : unverified ? undefined
    : state.ordinaryCheckNeeded ? "Your previous payment still needs confirming."
    : total === "0" && tradePending ? "All funds are reserved for unfinished payments or trades."
    : total === "0" && !recovering && !incoming && !savedConversion ? "Your wallet is empty. Receive Bitcoin to fund it." : undefined;
  const display = (value: string) => hideAmounts ? "•••••" : sats(value);
  const long = balance !== undefined && !hideAmounts && sats(balance).length > 9;
  const plain = recovering || state.ordinaryCheckNeeded || long;
  const heading = state.discoveryRequired ? "Funds found so far"
    : unverified && balance !== undefined ? "Last known balance" : showTotal ? "Wallet balance" : "Available balance";
  const amount = useRef<HTMLDivElement>(null);
  const lastValue = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = lastValue.current;
    lastValue.current = hideAmounts ? undefined : balance;
    if (!previous || !balance || previous === balance || hideAmounts || !amount.current?.getClientRects().length || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const motion = amount.current.animate([
      { opacity: .45, translate: "0 5px" },
      { opacity: 1, translate: "0 -1px", offset: .75 },
      { translate: "0 0" },
    ], { duration: 320, easing: "cubic-bezier(.2,.8,.2,1)" });
    return () => motion?.cancel();
  }, [balance, hideAmounts]);
  return (
    <section className="balance-overview" aria-label="Ark wallet">
      <div className="balance-scene">
        <div className="home-balance" data-illustrated={!plain} data-long={long}>
          {!plain && <div className="ark-water" aria-hidden="true">
            <div><img alt="" src="/assets/brand/boat.webp"/><i/></div>
          </div>}
          <div className="balance-heading">
            <h1>{heading}</h1>
            <Button variant="quiet" className="icon-button balance-visibility" aria-label={hideAmounts ? "Show amounts on Home" : "Hide amounts on Home"} onClick={onToggle}>
              {hideAmounts ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
            </Button>
            {checking && balance !== undefined && <span className="balance-sync" role="status" aria-label="Updating balance">
              <svg viewBox="0 0 20 16" width="20" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <path d="M0 5q3.5 -3 7 0t7 0t7 0t7 0t7 0"/>
                <path opacity=".6" d="M-5 10.5q3.5 -3 7 0t7 0t7 0t7 0t7 0t7 0"/>
              </svg>
            </span>}
            {retry && <Button variant="quiet" className="icon-button" aria-label="Retry balance update" onClick={onRetry}>
              <RefreshCw aria-hidden="true" />
            </Button>}
          </div>
          <div ref={amount} className="amount-large" data-wallet-total={balance !== undefined && balance === total ? "" : undefined}
            data-wallet-balance={balance !== undefined && balance === availableSats ? "" : undefined} aria-busy={checking}>
            {balance === undefined
              ? checking ? <span className="balance-loading" role="status" aria-label="Checking wallet balance"><i/><i/><i/></span>
                : <span aria-label="Balance unavailable">—</span>
              : <>{display(balance)}<span>sats</span></>}
          </div>
          {BigInt(state.reservedSats ?? "0") > 0n && !state.marketRecoveryRequired &&
            <div className="home-reserved">Reserved · {display(state.reservedSats!)} sats
              <HelpTip label="Reserved funds">These sats are set aside for active trades or pending payments and aren't available to spend.</HelpTip>
            </div>}
        </div>
        {children}
      </div>
      {(checking && (total === undefined || total === "0") || note) && <p className="balance-note" aria-hidden={!note}>{note}</p>}
      <dl className="balance-details">
        {receiving && incoming &&
          <div><dt>Incoming · {conversion && conversion.phase !== "completed" ? conversion.stage : receiving.stage}</dt>
            <dd>{display(receiving.pendingSats)} sats</dd></div>}
        {BigInt(state.pendingRecoverySats ?? "0") > 0n &&
          <div><dt>Awaiting recovery</dt><dd>{display(state.pendingRecoverySats!)} sats</dd></div>}
        {renewal &&
          <div><dt>Needs renewal</dt><dd>{display(renewalSats)} sats</dd></div>}
      </dl>
      {renewal && tradePending && <p className="caption">Funds reserved for trades can renew once the trade is resolved.</p>}
      {savedConversion && conversion.review &&
        <p className="balance-note">{display(conversion.review.gross)} sats in a saved Bitcoin conversion · {conversion.unsubmitted ? "pending local recovery before submission" : "needs provider confirmation"}</p>}
    </section>
  );
}

export function HomeMarket({
  onMarket, onBrowse, onCreateOffer, draftPending, liveTrades, publicOffers, actorFor, priorities, onOpenTrade, onAllTrades, hideAmounts, showGuide,
}: {
  onBrowse?: () => void;
  onMarket: (direction: "buy" | "sell") => void;
  onCreateOffer?: () => void;
  draftPending?: boolean;
  liveTrades: Trade[];
  publicOffers: Trade[];
  actorFor?: (trade: Trade) => string | undefined;
  priorities?: ReadonlyMap<string, Attention>;
  onOpenTrade?: (trade: Trade) => void;
  onAllTrades?: () => void;
  hideAmounts: boolean;
  showGuide: boolean;
}) {
  // useMarket already put actionable trades in order. Never derive a deadline
  // from display text or turn a waiting row into a payment prompt.
  const first = liveTrades[0];
  const next = first && (priorities?.get(first.id)?.rank ?? 5) < 5 ? first : undefined;
  const hasList = liveTrades.length > 0 || publicOffers.length > 0;
  const all = <Button variant="quiet" onClick={onAllTrades} aria-label="View all trades">View all <ChevronRight aria-hidden="true" /></Button>;
  const row = (trade: Trade, offer = false) => (
    <TradeListRow home key={trade.id} trade={trade} actor={actorFor?.(trade)} attention={priorities?.get(trade.id)}
      offer={offer} highlight={trade === next} hideAmounts={hideAmounts} onOpen={() => onOpenTrade?.(trade)} />
  );

  return <>
    {hasList && <section className="home-trades" aria-label="Your trades">
      <div className="home-section-heading"><h2>Your trades</h2>{all}</div>
      {liveTrades.length > 0 && <section aria-label={liveTrades.length === 1 ? "Trade in progress" : "Trades in progress"}>
        {liveTrades.map(trade => row(trade))}
      </section>}
      {publicOffers.length > 0 && <section aria-label="Your public offers">
        {publicOffers.map(trade => row(trade, true))}
      </section>}
    </section>}
    <section className="wallet-market-entry" aria-labelledby="home-market-title">
      <header className="home-market-heading">
        <h2 id="home-market-title">Marketplace</h2>
        {onBrowse && <Button variant="quiet" onClick={onBrowse}>Browse <ChevronRight aria-hidden="true"/></Button>}
      </header>
      <div className="wallet-market-actions">
        <Button variant="quiet" className="home-market-action" data-side="buy" {...marketArrowPress} onClick={() => onMarket("buy")}
          aria-labelledby="home-market-buy" aria-describedby="home-market-sellers">
          <MarketArrow side="buy" />
          <span id="home-market-buy">Buy Bitcoin</span>
          <small className="sr-only" id="home-market-sellers">Find a seller</small>
        </Button>
        <Button variant="quiet" className="home-market-action" data-side="sell" {...marketArrowPress} onClick={() => onMarket("sell")}
          aria-labelledby="home-market-sell" aria-describedby="home-market-buyers">
          <MarketArrow side="sell" />
          <span id="home-market-sell">Sell Bitcoin</span>
          <small className="sr-only" id="home-market-buyers">Find a buyer</small>
        </Button>
      </div>
      {onCreateOffer && <Button className="home-create" onClick={onCreateOffer}>{draftPending?"Open pending offer":<><Plus aria-hidden="true" />Create offer</>}</Button>}
      {showGuide && !hasList &&
        <a className="home-guide" href="#help/start/animal-names">
          <BookOpen aria-hidden="true" />A new face for every trade<ChevronRight aria-hidden="true" />
        </a>}
    </section>
  </>;
}
