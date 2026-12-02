import {useEffect,useLayoutEffect,useRef,useState,type ReactNode} from "react";
import {ArrowDownLeft,ArrowUpRight,ChevronDown,ChevronRight,Settings2} from "lucide-react";
import type {Trade} from "../protocol";
import {fiat,sats} from "../protocol";
import {Button,Dialog,Empty,Notice} from "../ui/controls";
import {Persona} from "../ui/Persona";
import {currencies,paymentMethod,paymentMethods,inactiveDraft,expiredOffer,premiumPercent} from "./catalog";
import type {TradeDetails} from "./model";
import {MethodAsset} from "./PaymentMethod";
import {useNow,timeLeft} from "../ui/time";
import {activityAction,estimatedTrade,statusTone,tradePeople,tradeStatus,tradeTitle} from "./view";
import type {WalletReply} from "../wallet/types";

export type OfferAction="pause"|"resume"|"discard";
export type AvailabilityState={action:OfferAction;pending:boolean;unknown?:boolean;error?:string};
type AvailabilityActions={tradeAction:(trade:Trade,action:OfferAction)=>Promise<WalletReply>};
export function useOfferAvailability(actions:AvailabilityActions,onTrade:(trade:Trade)=>void,scope?:string,
  retained:NonNullable<WalletReply["pendingAvailability"]>=[]){
  const [rows,setRows]=useState<Record<string,AvailabilityState>>({});
  const lifetime=useRef({scope}),current=useRef({actions,onTrade});current.current={actions,onTrade};
  if(lifetime.current.scope!==scope)lifetime.current={scope};
  useEffect(()=>setRows({}),[scope]);
  const active=useRef(new Set<string>());
  async function change(trade:Trade,action:OfferAction){
    const session=lifetime.current,key=`${scope}:${trade.id}`;
    if(active.current.has(key))return;
    active.current.add(key);setRows(old=>({...old,[trade.id]:{action,pending:true}}));
    try{
      const result=await current.current.actions.tradeAction(trade,action);
      if(lifetime.current!==session)return;
      if(result.trade)current.current.onTrade(result.trade);
      const saved=result.pendingAvailability?.find(row=>row.id===trade.id);
      const row:AvailabilityState=saved?{action:saved.action,pending:false,unknown:true}:
        {action,pending:false,error:result.availabilityFailure};
      setRows(old=>({...old,[trade.id]:row}));
    }catch(error){
      if(lifetime.current!==session)return;
      setRows(old=>({...old,[trade.id]:{action,pending:false,unknown:true,error:error instanceof Error?error.message:"The result is unknown. Retry the saved action."}}));
    }finally{active.current.delete(key);}
  }
  return {change,state:(id:string):AvailabilityState|undefined=>rows[id]??retained.filter(row=>row.id===id).map(row=>({action:row.action,pending:false,unknown:true}))[0]};
}
export type OfferAvailability=ReturnType<typeof useOfferAvailability>;
export type OfferFilter="all"|"listed"|"paused"|"draft";
export const ownOffer=(trade:Trade,actor?:string)=>trade.maker===actor&&["draft","listed","paused","withdrawing"].includes(trade.state);
export type ListPage={next?:string;loading:boolean;loaded:boolean;error:string};
export function ListContinuation({page,onMore,label="trades"}:{page:ListPage;onMore:()=>void;label?:string}){
  return <>{page.error&&<Notice tone="danger">{page.error}</Notice>}
    {(page.next||page.error)&&<Button className="load-more" disabled={page.loading} onClick={onMore}>
      {page.loading?`Loading ${label}...`:page.error?`Retry ${label}`:`More ${label}`}</Button>}
  </>;
}
export function OfferAvailabilityControls({trade,availability,at}:{trade:Trade;availability:OfferAvailability;at?:number}){
  const state=availability.state(trade.id),action=state?.unknown?state.action:trade.state==="paused"?"resume":"pause";
  const valid=["listed","paused"].includes(trade.state)&&!!offerDisplay(trade).publicUntil&&!expiredOffer(trade,at,offerDisplay(trade))||state?.unknown;
  return <div className="offer-availability">
    {valid&&<Button variant="secondary" aria-disabled={state?.pending||undefined} aria-busy={state?.pending||undefined}
      onClick={()=>{if(!state?.pending)void availability.change(trade,action);}}>
      {state?.pending?action==="discard"?"Deleting draft…":action==="pause"?"Pausing...":"Resuming...":state?.unknown?"Check saved result":action==="pause"?"Pause offer":"Resume offer"}
    </Button>}
    {(state?.pending||state?.unknown||state?.error)&&<p role="status" className="caption">
      {state.pending?action==="discard"?"Deleting this unfunded draft…":action==="pause"?"Pausing this offer...":"Checking the deposit before resuming...":state.unknown?
        action==="discard"?"The deletion result is unknown. Retry the saved action.":`Checking whether your offer ${action==="pause"?"paused":"resumed"}. Retry the saved action to check its result.`:state.error}
    </p>}
  </div>;
}
// Presentation only. Immutable rows share a small projection for as long as
// they are displayed. Execution still consumes the original signed trade.
const displays=new WeakMap<Trade,{
  minimumFiat?:string;premiumBps?:number;publicUntil?:number;draftExpiresAt?:number;discardedAt?:number;
  reserved:boolean;methods:string[];appearance?:string;
}>();
function offerDisplay(trade:Trade){
  let view=displays.get(trade);
  if(!view){
    const d:Partial<TradeDetails>=trade.details?JSON.parse(trade.details):{};
    view={minimumFiat:d.minimumFiat,premiumBps:d.premiumBps,publicUntil:d.publicUntil,draftExpiresAt:d.draftExpiresAt,
      discardedAt:d.discardedAt,reserved:!!d.locks?.length||!!Object.keys(d.funding??{}).length,
      methods:d.paymentMethods??[],appearance:d.maker?.appearance};
    displays.set(trade,view);
  }
  return view;
}
function offerFiat(trade:Trade){
  const {minimumFiat}=offerDisplay(trade);
  const range=minimumFiat&&minimumFiat!==trade.maximum_fiat_minor;
  return `${range?`${fiat(minimumFiat!,trade.fiat_currency)}–`:""}${fiat(trade.maximum_fiat_minor??trade.fiat_minor,trade.fiat_currency)}`;
}
function OfferAmount({trade}:{trade:Trade}){
  const {premiumBps,methods}=offerDisplay(trade);
  return <div className="offer-summary">
    <strong>{offerFiat(trade)} <small>{trade.fiat_currency}</small></strong>
    <small className="offer-fiat">{premiumPercent(premiumBps)}</small>
    <span className="offer-method" title={methods.map(id=>paymentMethod(id)?.name).join(" · ")}>{methods.map(id=><span className="payment-method-label" key={id}><MethodAsset id={id}/>{paymentMethod(id)?.name}</span>)}</span>
  </div>;
}

const marketSorts = {
  listed: "Listing order",
  expiry: "Expiring soon",
  premiumLow: "Lowest premium",
  premiumHigh: "Highest premium",
};
type MarketSort = keyof typeof marketSorts;
export type MarketFilter = {
  direction: "all" | "buy" | "sell";
  currency: string;
  method: string;
  premium: string;
  sort: MarketSort;
};
export const defaultMarketFilter: MarketFilter = { direction: "all", currency: "", method: "", premium: "", sort: "listed" };

export function MarketOffers({
  trades,
  actorFor,
  onOpen,
  page,
  onMore,
  onCreate,
  onOwnOffers,
  filter,
  onFilter,
  at,
}: {
  trades: Trade[];
  actorFor: (trade: Trade) => string | undefined;
  onOpen: (trade: Trade) => void;
  page: ListPage;
  onMore: () => void;
  onCreate: () => void;
  onOwnOffers: () => void;
  filter: MarketFilter;
  onFilter: (filter: MarketFilter) => void;
  at?: number;
}) {
  const { direction, currency, method, premium, sort } = filter;
  const clock = useNow(at === undefined ? 30000 : 0);
  const now = at ?? clock;
  const ceiling = premium === "" ? Infinity : Math.round(Number(premium) * 100);
  const filtered = direction !== "all" || !!currency || !!method || premium !== "";
  const shown = trades.flatMap(trade => {
    const view = offerDisplay(trade);
    const actor = actorFor(trade);
    const title = tradeTitle(trade, actor);
    const side = title.startsWith("Buy ") ? "buy" : title.startsWith("Sell ") ? "sell" : "manage";
    if ((direction !== "all" && side !== direction) || (currency && trade.fiat_currency !== currency) ||
        expiredOffer(trade, now, view) || (method && !view.methods.includes(method)) ||
        (view.premiumBps ?? 0) > ceiling) return [];
    return [{trade, view, side, own:actor === trade.maker}];
  });
  if (sort === "expiry") shown.sort((a,b) => (a.view.publicUntil ?? Infinity) - (b.view.publicUntil ?? Infinity));
  if (sort === "premiumLow" || sort === "premiumHigh") {
    const sign = sort === "premiumLow" ? 1 : -1;
    shown.sort((a,b) => sign * ((a.view.premiumBps ?? 0) - (b.view.premiumBps ?? 0)));
  }
  return (
    <section aria-label="Open offers" className="trade-index">
      <div className="market-toolbar">
        <div className="market-directions" role="group" aria-label="Trade direction">
          {(["all","buy","sell"] as const).map(value => <Button key={value} variant="quiet" aria-pressed={direction === value}
            onClick={() => onFilter({ ...filter, direction:value })}>{value === "all" ? "All offers" : value === "buy" ? "Buy BTC" : "Sell BTC"}</Button>)}
        </div>
        <Button variant="quiet" className="market-own-offers" onClick={onOwnOffers}>Your offers</Button>
      </div>
      <div className="market-filters" role="group" aria-label="Filter and sort offers">
        <label className="market-filter-field">Currency
          <span className="market-select">
            <select aria-label="Filter currency" value={currency} onChange={e => onFilter({ ...filter, currency:e.target.value })}>
              <option value="">All currencies</option>
              {currencies.map(c => <option key={c.code} value={c.code}>{c.code}</option>)}
            </select>
            <ChevronDown aria-hidden="true" />
          </span>
        </label>
        <label className="market-filter-field">Payment method
          <span className="market-select">
            <select aria-label="Filter payment method" value={method} onChange={e => onFilter({ ...filter, method:e.target.value })}>
              <option value="">All methods</option>
              {paymentMethods.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            <ChevronDown aria-hidden="true" />
          </span>
        </label>
        <label className="market-filter-field">Max premium
          <span className="market-premium-input">
            <input aria-label="Maximum premium (%)" type="number" min="-99.99" max="999" step="0.01" placeholder="Any"
              value={premium} onChange={e => onFilter({ ...filter, premium:e.target.value })} />
            <span aria-hidden="true">%</span>
          </span>
        </label>
        <label className="market-filter-field">Sort by
          <span className="market-select">
            <select aria-label={page.next ? "Sort loaded offers" : "Sort offers"} value={sort}
              onChange={e => onFilter({ ...filter, sort:e.target.value as MarketSort })}>
              {Object.entries(marketSorts).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <ChevronDown aria-hidden="true" />
          </span>
        </label>
      </div>
      <div className="market-results">
        <p role="status" className="caption">
          {!page.loaded && page.loading ? "Loading offers…" : page.loaded ?
            `${shown.length} ${filtered ? "matching " : ""}${shown.length === 1 ? "offer" : "offers"}${page.next ? " loaded" : ""}` : ""}
        </p>
        {filtered && <Button variant="quiet" onClick={() => onFilter({ ...defaultMarketFilter, sort })}>Clear filters</Button>}
      </div>
      {shown.length > 0 && <div className="market-book">
        <div className="market-columns" aria-hidden="true">
          <span>Side</span><span>Fiat amount</span><span>Payment method</span><span>Premium</span><span>Expires</span>
        </div>
        {shown.map(({trade,view,side,own}) => {
          const DirectionIcon = side === "buy" ? ArrowDownLeft : side === "sell" ? ArrowUpRight : Settings2;
          const amount = `${offerFiat(trade)} ${trade.fiat_currency}`;
          const methods = method && view.methods.includes(method) ? [method, ...view.methods.filter(id => id !== method)] : view.methods;
          const methodNames = methods.map(id => paymentMethod(id)?.name).filter(Boolean);
          const remaining = timeLeft(view.publicUntil, now);
          return <article key={trade.id} data-offer-id={trade.id}>
            <button type="button" className="market-row" data-side={side} onClick={() => onOpen(trade)}>
              <span className="market-side"><DirectionIcon aria-hidden="true" />{side === "manage" ? "Manage" : side === "buy" ? "Buy" : "Sell"}<span className="sr-only">{side === "manage" ? " offer" : " Bitcoin"}</span></span>
              <strong className="market-amount">{amount}</strong>
              <span className="market-method" title={methodNames.join(" · ")}>
                {methodNames.length ? <>
                  <span className="market-method-marks" aria-hidden="true">{methods.map(id => <MethodAsset key={id} id={id} />)}</span>
                  <span className={methodNames.length === 1 ? "market-method-name" : "market-method-names"}>{methodNames.join(", ")}</span>
                </> : "—"}
              </span>
              <span className="market-premium"><span className="sr-only">Premium </span>{premiumPercent(view.premiumBps)}</span>
              <span className="market-expiry">{remaining ? <><span className="sr-only">Expires </span>{remaining}</> : "—"}</span>
              {own && side !== "manage" && <span className="sr-only">Manage offer</span>}
              <ChevronRight className="market-review" aria-hidden="true" />
            </button>
          </article>;
        })}
      </div>}
      {!shown.length && page.loaded && !page.error && (
        <Empty title={filtered ? "No matching offers" : "No open offers"} action={<Button onClick={onCreate}>Create offer</Button>}>
          {page.next ? "Load more offers to check the remaining results." : filtered ? "Try other filters or create your own offer." : "Create an offer to get started."}
        </Empty>
      )}
      <ListContinuation page={page} onMore={onMore} label="offers" />
    </section>
  );
}

export function OwnedOffers({
  trades,
  actorFor,
  onOpen,
  onClose,
  availability,
  page,
  onMore,
  onCreate,
  filter,
  onFilter,
  at,
}: {
  trades: Trade[];
  actorFor: (trade: Trade) => string | undefined;
  onOpen: (trade: Trade) => void;
  onClose: (trade: Trade) => void;
  availability: OfferAvailability;
  page: ListPage;
  onMore: () => void;
  onCreate: () => void;
  filter: OfferFilter;
  onFilter: (filter: OfferFilter) => void;
  at?: number;
}) {
  const clock = useNow(at === undefined ? 30000 : 0);
  const now = at ?? clock;
  const [deleting, setDeleting] = useState<Trade>();
  const own = trades.filter(
    (trade) => ownOffer(trade, actorFor(trade)) && !inactiveDraft(trade, now, offerDisplay(trade)),
  );
  const shown = own.filter((trade) => filter === "all" || trade.state === filter);
  const section = useRef<HTMLElement>(null);
  const order = useRef<string[]>([]);
  const focused = useRef<{ id: string; node: HTMLElement } | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = order.current;
    order.current = shown.map((trade) => trade.id);
    const lost = focused.current;
    const root = section.current;
    if (!lost || lost.node.isConnected || !root) return;
    focused.current = undefined;
    if (document.activeElement !== document.body) return;
    const at = previous.indexOf(lost.id);
    const remaining = new Set(order.current);
    const id =
      [...previous.slice(at + 1), ...previous.slice(0, at).reverse()].find((id) =>
        remaining.has(id),
      ) ?? order.current[0];
    const row = id
      ? root.querySelector<HTMLElement>(`[data-owned-offer="${CSS.escape(id)}"]`)
      : undefined;
    const target =
      row?.querySelector<HTMLButtonElement>(".offer-availability button, button:not(:disabled)") ??
      root.querySelector<HTMLButtonElement>('.offer-filters [aria-pressed="true"]');
    target?.focus();
  });
  const changed = trades.filter((trade) => {
    const state = availability.state(trade.id);
    return (
      trade.maker === actorFor(trade) &&
      !ownOffer(trade, actorFor(trade)) &&
      (state?.pending || state?.unknown || state?.error)
    );
  });
  const label =
    filter === "listed"
      ? "open "
      : filter === "paused"
        ? "paused "
        : filter === "draft"
          ? "draft "
          : "";
  return (
    <section
      ref={section}
      className="trade-index"
      aria-label="Your offers"
      aria-busy={page.loading || (!page.loaded && !page.error)}
      onFocusCapture={(event) => {
        if ((event.target as HTMLElement).closest("dialog")) return;
        const node = event.target as HTMLElement;
        const row = node.closest<HTMLElement>("[data-owned-offer]");
        focused.current = row ? { id: row.dataset.ownedOffer!, node } : undefined;
      }}
      onBlurCapture={(event) => {
        if (!deleting && event.target === focused.current?.node && event.target.isConnected)
          focused.current = undefined;
      }}
    >
      <div className="list-heading">
        <h2>Your offers</h2>
        <Button onClick={onCreate}>Create offer</Button>
      </div>
      <div className="offer-filters" role="group" aria-label="Offer availability filter">
        {(
          [
            ["all", "All"],
            ["listed", "Open"],
            ["paused", "Paused"],
            ["draft", "Draft"],
          ] as const
        ).map(([value, text]) => (
          <Button
            key={value}
            variant="quiet"
            aria-pressed={filter === value}
            onClick={() => onFilter(value)}
          >
            {text}
          </Button>
        ))}
      </div>
      {(page.loaded || !!own.length) && (
        <p className="caption">
          {shown.length} {label}
          {shown.length === 1 ? "offer" : "offers"}
          {page.next && filter === "all" ? " loaded" : ""}
          {filter !== "all" ? ` · ${own.length} ${page.next ? "loaded" : "total"}` : ""}
          {page.next ? " · More trades may contain other offers." : ""}
        </p>
      )}
      {own.some((trade) => trade.state === "paused") && (
        <p className="caption">
          Pausing hides an offer from the market and keeps its deposit locked.
        </p>
      )}
      {!page.loaded && page.loading && <p role="status">Loading your offers...</p>}
      {changed.map((trade) => {
        const state = availability.state(trade.id)!;
        return (
          <Notice key={trade.id}>
            {state.error ?? "This offer was taken. Open the trade to continue."}
            {state.unknown && (
              <OfferAvailabilityControls trade={trade} availability={availability} at={now} />
            )}
            <Button variant="quiet" onClick={() => onOpen(trade)}>
              Open trade
            </Button>
          </Notice>
        );
      })}
      <div className="managed-offers">
        {shown.map((trade) => {
          const state = availability.state(trade.id);
          const view = offerDisplay(trade);
          return (
            <article className="managed-offer" data-owned-offer={trade.id} key={trade.id}>
              <div className="offer-person">
                <Persona publicKey={trade.maker} appearance={view.appearance} name="short" tint />
                <strong>{trade.maker_role === "buyer" ? "Buy Bitcoin" : "Sell Bitcoin"}</strong>
              </div>
              <OfferAmount trade={trade} />
              <div className="offer-state">
                <span>
                  {expiredOffer(trade, now, view)
                    ? "Public timer ended"
                    : trade.state === "paused"
                      ? view.publicUntil ? "Paused · Hidden from the market" : "Offer wasn’t published"
                      : tradeStatus(trade)}
                </span>
                <strong>
                  {trade.state === "draft"
                    ? "Deposit not locked"
                    : `${sats(trade.maker_bond_sats)} sats locked`}
                </strong>
              </div>
              <div className="offer-actions">
                <OfferAvailabilityControls trade={trade} availability={availability} at={now} />
                <Button variant="quiet" disabled={state?.pending} onClick={() => onOpen(trade)}>
                  {trade.state === "draft" ? "Continue" : "Open offer"}
                </Button>
                {trade.state === "draft" && !view.reserved && (
                  <Button
                    variant="quiet"
                    aria-disabled={state?.pending || undefined}
                    aria-busy={state?.pending || undefined}
                    onClick={() => {
                      if (!state?.pending) setDeleting(trade);
                    }}
                  >
                    Delete draft
                  </Button>
                )}
                {["listed", "paused"].includes(trade.state) && (
                  <Button
                    variant="quiet"
                    disabled={state?.pending || state?.unknown}
                    onClick={() => onClose(trade)}
                  >
                    Close offer
                  </Button>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {!shown.length && !changed.length && page.loaded && !page.error && (
        <Empty
          title={
            page.next
              ? "No matching offers in loaded trades"
              : filter !== "all"
                ? "No matching offers"
                : "No offers yet"
          }
          action={
            filter !== "all" ? (
              <Button onClick={() => onFilter("all")}>Show all offers</Button>
            ) : (
              <Button onClick={onCreate}>Create offer</Button>
            )
          }
        >
          {page.next
            ? "Load more trades to continue checking your offers."
            : "Your open, paused and unfinished offers appear here."}
        </Empty>
      )}
      <ListContinuation page={page} onMore={onMore} />
      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(undefined)}
        title="Delete draft?"
        description="This offer has no reserved funding."
        footer={
          <div className="action-row">
            <Button onClick={() => setDeleting(undefined)}>Keep draft</Button>
            <Button
              variant="primary"
              onClick={() => {
                if (deleting) void availability.change(deleting, "discard");
                setDeleting(undefined);
              }}
            >
              Delete draft
            </Button>
          </div>
        }
      >
        <p>Your unfunded draft will be removed. Drafts expire after 30 minutes.</p>
      </Dialog>
    </section>
  );
}

export function TradeListRow({
  trade,
  actor,
  onOpen,
}: {
  trade: Trade;
  actor?: string;
  onOpen: () => void;
}) {
  const parsed = trade.details ? (JSON.parse(trade.details) as TradeDetails) : undefined;
  const people = tradePeople(trade, actor, parsed);
  return (
    <button
      type="button"
      className="trade-history-row"
      data-activity-trade={trade.id}
      onClick={onOpen}
    >
      <span className="history-personas" aria-label="You and your trading partner">
        <Persona
          publicKey={people.own?.actor ?? trade.maker}
          appearance={people.own?.appearance}
          name={false}
          tint
        />
        {people.peer && (
          <Persona
            publicKey={people.peer.actor}
            appearance={people.peer.appearance}
            name={false}
            tint
          />
        )}
      </span>
      <span>
        <strong>{activityAction(trade, actor)}</strong>
        <small>
          {fiat(trade.fiat_minor, trade.fiat_currency)} {trade.fiat_currency} ·{" "}
          {estimatedTrade(trade) ? "≈ " : ""}
          {sats(trade.principal_sats)} sats · {trade.id.slice(-6)}
        </small>
      </span>
      <span className="status-label" data-tone={statusTone(trade)}>{tradeStatus(trade, actor, parsed)}</span>
    </button>
  );
}

export function TradeList({
  trades,
  actorFor,
  onOpen,
  page,
  onMore,
  history = false,
  emptyAction,
  showContinuation = true,
}: {
  trades: Trade[];
  actorFor: (trade: Trade) => string | undefined;
  onOpen: (trade: Trade) => void;
  page: ListPage;
  onMore: () => void;
  history?: boolean;
  emptyAction?: ReactNode;
  showContinuation?: boolean;
}) {
  return (
    <section className="trade-index" aria-label={history ? "Trade history" : "In progress"}>
      <h2>{history ? "Trade history" : "In progress"}</h2>
      {!page.loaded && page.loading && <p role="status">Loading trades...</p>}
      <div className="trade-history-list">
        {trades.map((trade) => (
          <TradeListRow
            key={trade.id}
            trade={trade}
            actor={actorFor(trade)}
            onOpen={() => onOpen(trade)}
          />
        ))}
      </div>
      {!trades.length && page.loaded && !page.error && (
        <Empty
          title={
            page.next
              ? "No matching trades in loaded records"
              : history
                ? "No completed trades yet"
                : "No trades in progress"
          }
          action={emptyAction}
        >
          {page.next
            ? "Load more to continue checking."
            : history
              ? "Completed, cancelled and withdrawn trades appear here."
              : "Your matched trades appear here."}
        </Empty>
      )}
      {showContinuation&&<ListContinuation page={page} onMore={onMore} label={history ? "history" : "trades"} />}
    </section>
  );
}
