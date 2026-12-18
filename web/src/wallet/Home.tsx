import type { ReactNode } from "react";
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
  const { belowMinimum, receiving, conversion, availableSats } = state;
  const total = state.totalSats ?? availableSats;
  const unverified = !state.connected || !online;
  // A background balance read can fail after opening finished. No new
  // preparation is running in that case, so offer a retry in the same spot.
  const retry = online && !state.connected && state.preparation?.phase === "ready";
  const checking = online && !retry && (!state.connected || total === undefined) && state.preparation?.phase !== "paused";
  const recovering = state.discoveryRequired || state.marketRecoveryRequired;
  const showTotal = recovering || state.ordinaryCheckNeeded || availableSats === undefined;
  const balance = showTotal ? total : availableSats;
  const renewal = BigInt(state.recoverableSats ?? "0") - BigInt(belowMinimum?.sats ?? "0");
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
  return (
    <section className="balance-overview" aria-label="Ark wallet">
      <div className="home-balance" data-illustrated={!plain} data-long={long}>
        <div className="balance-heading">
          <h1>{heading}</h1>
          <Button variant="quiet" className="icon-button" aria-label={hideAmounts ? "Show amounts on Home" : "Hide amounts on Home"} onClick={onToggle}>
            {hideAmounts ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </Button>
          {checking && balance !== undefined && <span className="balance-sync" role="status" aria-label="Updating balance">
            <RefreshCw className="pending-icon" aria-hidden="true" />
          </span>}
          {retry && <Button variant="quiet" className="icon-button" aria-label="Retry balance update" onClick={onRetry}>
            <RefreshCw aria-hidden="true" />
          </Button>}
        </div>
        <div className="amount-large" data-wallet-total={balance !== undefined && balance === total ? "" : undefined}
          data-wallet-balance={balance !== undefined && balance === availableSats ? "" : undefined} aria-busy={checking}>
          {balance === undefined
            ? checking ? <span className="balance-loading" role="status" aria-label="Checking wallet balance"><i/><i/><i/></span>
              : <span aria-label="Balance unavailable">—</span>
            : <>{display(balance)}<span>sats</span></>}
        </div>
      </div>
      {children}
      {(checking && (total === undefined || total === "0") || note) && <p className="balance-note" aria-hidden={!note}>{note}</p>}
      <dl className="balance-details">
        {BigInt(state.reservedSats ?? "0") > 0n && !state.marketRecoveryRequired &&
          <div><dt>Reserved</dt><dd>{display(state.reservedSats!)} sats</dd></div>}
        {receiving && incoming &&
          <div><dt>Incoming · {conversion && conversion.phase !== "completed" ? conversion.stage : receiving.stage}</dt>
            <dd>{display(receiving.pendingSats)} sats</dd></div>}
        {BigInt(state.pendingRecoverySats ?? "0") > 0n &&
          <div><dt>Awaiting recovery</dt><dd>{display(state.pendingRecoverySats!)} sats</dd></div>}
        {renewal > 0n &&
          <div><dt>Needs renewal</dt><dd>{display(String(renewal))} sats</dd></div>}
        {belowMinimum &&
          <div>
            <dt className="help-label">Below minimum
              <HelpTip label="the spending minimum">An Ark output needs at least {sats(belowMinimum.minimum)} sats to be spendable. The wallet can combine these sats with other eligible funds in a later batch.</HelpTip>
            </dt>
            <dd>{display(belowMinimum.sats)} sats</dd>
          </div>}
      </dl>
      {renewal > 0n && tradePending && <p className="caption">Funds reserved for trades can renew once the trade is resolved.</p>}
      {savedConversion && conversion.review &&
        <p className="balance-note">{display(conversion.review.gross)} sats in a saved Bitcoin conversion · {conversion.unsubmitted ? "pending local recovery before submission" : "needs provider confirmation"}</p>}
    </section>
  );
}

export function HomeMarket({
  onMarket, onCreateOffer, draftPending, liveTrades, publicOffers, actorFor, priorities, onOpenTrade, onAllTrades, hideAmounts, showGuide,
}: {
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
  const remaining = next ? liveTrades.slice(1) : liveTrades;
  const hasList = remaining.length > 0 || publicOffers.length > 0;
  const all = <Button variant="quiet" onClick={onAllTrades} aria-label="View all trades">View all <ChevronRight aria-hidden="true" /></Button>;
  const row = (trade: Trade, offer = false) => (
    <TradeListRow key={trade.id} trade={trade} actor={actorFor?.(trade)} attention={priorities?.get(trade.id)}
      offer={offer} highlight={trade === next} hideAmounts={hideAmounts} onOpen={() => onOpenTrade?.(trade)} />
  );

  return <>
    {next &&
      <section className="home-priority" aria-label="Trade in progress">
        <div className="home-section-heading"><h2>{next.state === "matched" && next.maker_role === "buyer" && next.maker === actorFor?.(next)
          ? "Trade in progress" : "Needs your attention"}</h2>{!hasList && all}</div>
        {row(next)}
      </section>}
    <section className="wallet-market-entry" aria-labelledby="home-market-title">
      <header className="home-market-heading">
        <h2 id="home-market-title">Marketplace</h2>
        {onCreateOffer && <Button onClick={onCreateOffer}>{draftPending?"Open pending offer":<><Plus aria-hidden="true" />Create offer</>}</Button>}
      </header>
      <div className="wallet-market-actions">
        <Button variant="quiet" className="home-market-action" data-side="buy" {...marketArrowPress} onClick={() => onMarket("buy")}
          aria-labelledby="home-market-buy" aria-describedby="home-market-sellers">
          <MarketArrow side="buy" />
          <span id="home-market-buy">Buy Bitcoin</span>
          <small id="home-market-sellers">Find a seller</small>
        </Button>
        <Button variant="quiet" className="home-market-action" data-side="sell" {...marketArrowPress} onClick={() => onMarket("sell")}
          aria-labelledby="home-market-sell" aria-describedby="home-market-buyers">
          <MarketArrow side="sell" />
          <span id="home-market-sell">Sell Bitcoin</span>
          <small id="home-market-buyers">Find a buyer</small>
        </Button>
      </div>
      {showGuide && !next && !hasList &&
        <a className="home-guide" href="#help/start/animal-names">
          <BookOpen aria-hidden="true" />A new face for every trade<ChevronRight aria-hidden="true" />
        </a>}
    </section>
    {hasList &&
      <section className="home-trades" aria-label="Your trades">
        {remaining.length > 0 &&
          <section aria-label={remaining.length === 1 ? "Trade in progress" : "Trades in progress"}>
            <div className="home-section-heading"><h2>{next ? "Other trades" : "Your trades"}</h2>{all}</div>
            {remaining.map(trade => row(trade))}
          </section>}
        {publicOffers.length > 0 &&
          <section aria-label="Your public offers">
            <div className="home-section-heading"><h2>Your offers</h2>{!remaining.length && all}</div>
            {publicOffers.map(trade => row(trade, true))}
          </section>}
      </section>}
  </>;
}
