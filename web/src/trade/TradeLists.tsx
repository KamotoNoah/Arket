import {useEffect,useLayoutEffect,useRef,useState,type ReactNode} from "react";
import {ArrowDownLeft,ArrowUpRight,ChevronDown,ChevronRight,Settings2} from "lucide-react";
import type {Trade} from "../protocol";
import {fiat,sats} from "../protocol";
import {Button,Dialog,Empty,Notice} from "../ui/controls";
import {Persona} from "../ui/Persona";
import {quotedOfferRange,type ExchangeRate,currencies,paymentMethod,paymentMethods,inactiveDraft,expiredOffer,premiumPercent} from "./catalog";
import type {TradeDetails} from "./model";
import {ListingClock} from "./TradeNavigation";
import {MethodAsset} from "./PaymentMethod";
import {useNow} from "../ui/time";
import {activityAction,estimatedTrade,statusTone,tradePeople,tradeStatus,tradeTitle} from "./view";
import type {WalletReply} from "../wallet/types";

export type OfferAction="pause"|"resume"|"discard";
export type AvailabilityState={action:OfferAction;pending:boolean;unknown?:boolean;error?:string};
type AvailabilityActions={tradeAction:(request:{trade:Trade;action:OfferAction})=>Promise<WalletReply>};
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
      const result=await current.current.actions.tradeAction({trade,action});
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
export const isOffer=(trade:Trade)=>["draft","listed","paused","withdrawing"].includes(trade.state);
export const ownOffer=(trade:Trade,actor?:string)=>trade.maker===actor&&isOffer(trade);
export const wasPublished=(trade:Trade)=>trade.state==="listed"||!!offerDisplay(trade).publicUntil;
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
  renewing?:boolean;reserved:boolean;methods:string[];appearance?:string;
}>();
function offerDisplay(trade:Trade){
  let view=displays.get(trade);
  if(!view){
    const d:Partial<TradeDetails>=trade.details?JSON.parse(trade.details):{};
    view=trade.listing_display?{...trade.listing_display,reserved:true}:{minimumFiat:d.minimumFiat,premiumBps:d.premiumBps,publicUntil:d.publicUntil,draftExpiresAt:d.draftExpiresAt,
      discardedAt:d.discardedAt,renewing:!!d.rollover,reserved:!!d.rollover||!!d.locks?.length||!!Object.keys(d.funding??{}).length,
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
function offerStatus(trade:Trade,now:number){
  const view=offerDisplay(trade);
  if(expiredOffer(trade,now,view))return "Public timer ended";
  if(trade.state==="paused")return view.publicUntil?"Paused · Hidden from the market":"Offer wasn’t published";
  return tradeStatus(trade);
}
function OfferMethods({methods}:{methods:string[]}){
  return <span className="market-method">{methods.map(id=><span key={id} className="payment-method-label"><MethodAsset id={id}/>{paymentMethod(id)?.name}</span>)}</span>;
}
function OfferAmount({trade}:{trade:Trade}){
  const {premiumBps,methods}=offerDisplay(trade);
  return <div className="offer-summary">
    <strong>{offerFiat(trade)} <small>{trade.fiat_currency}</small></strong>
    <small className="offer-fiat">{premiumPercent(premiumBps)}</small>
    <OfferMethods methods={methods} />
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

function useOfferClock(trades:Trade[],at?:number){
  const current=at??Date.now();
  let next:number|undefined;
  for(const trade of trades){
    const display=offerDisplay(trade);
    const end=trade.state==="draft"?display.draftExpiresAt:display.publicUntil;
    if(end&&end*1000>current&&(next===undefined||end*1000<next))next=end*1000;
  }
  return useNow(at===undefined?30000:0,next);
}

export function MarketOffers({
  trades,
  actorFor,
  onOpen,
  page,
  onMore,
  onCreate,
  readRate,
  onOwnOffers,
  filter,
  onFilter,
  at,
}: {
  trades: Trade[];
  actorFor: (trade: Trade) => string | undefined;
  onOpen: (trade: Trade, method?:string) => void;
  page: ListPage;
  onMore: () => void;
  readRate?:(currency:string,signal:AbortSignal)=>Promise<ExchangeRate>;
  onCreate?: () => void;
  onOwnOffers?: () => void;
  filter: MarketFilter;
  onFilter: (filter: MarketFilter) => void;
  at?: number;
}) {
  const { direction, currency, method, premium, sort } = filter;
  const clock = useOfferClock(trades,at);
  const now = at ?? clock;
  const ceiling = premium === "" ? Infinity : Math.round(Number(premium) * 100);
  const filtered = direction !== "all" || !!currency || !!method || premium !== "";
  const currencySet=[...new Set(trades.map(t=>t.fiat_currency))].sort().join(",");
  const [rates,setRates]=useState<Record<string,ExchangeRate>>({});
  const quotePeriod=Math.floor(now/300000);
  useEffect(()=>{
    if(!readRate||!currencySet)return;
    const abort=new AbortController();
    for(const currency of currencySet.split(",")){
      void readRate(currency,abort.signal).then(rate=>{
        if(!abort.signal.aborted)setRates(old=>({...old,[currency]:rate}));
      }).catch(()=>{});
    }
    return ()=>abort.abort();
  },[readRate,currencySet,quotePeriod]);
  const shown = trades.flatMap(trade => {
    const view = offerDisplay(trade);
    const actor = actorFor(trade);
    const title = tradeTitle(trade, actor);
    const side = title.startsWith("Buy ") ? "buy" : title.startsWith("Sell ") ? "sell" : "manage";
    if ((direction !== "all" && side !== direction) || (currency && trade.fiat_currency !== currency) ||
        expiredOffer(trade, now, view) || (method && !view.methods.includes(method)) ||
        (view.premiumBps ?? 0) > ceiling) return [];
    const rate=rates[trade.fiat_currency];
    const priced=rate&&now-Date.parse(rate.as_of)<900000&&view.minimumFiat&&trade.maximum_fiat_minor;
    const range=priced?quotedOfferRange(view.minimumFiat!,trade.maximum_fiat_minor!,rate,view.premiumBps??0,trade.maker_bond_sats,trade.maker_role==="seller",trade.economics):undefined;
    if(priced&&!range&&actor!==trade.maker)return [];
    return [{trade, view, side, range, own:actor === trade.maker}];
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
        {onOwnOffers && <Button variant="quiet" className="market-own-offers" onClick={onOwnOffers}>Your offers</Button>}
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
          <span>Side</span><span>Fiat amount</span><span>Payment method</span><span>Premium</span><span>Listing time</span>
        </div>
        {shown.map(({trade,view,side,range,own}) => {
          const DirectionIcon = side === "buy" ? ArrowDownLeft : side === "sell" ? ArrowUpRight : Settings2;
          const amount = `${range?(range.minimum===range.maximum?fiat(range.maximum,trade.fiat_currency):fiat(range.minimum,trade.fiat_currency)+"–"+fiat(range.maximum,trade.fiat_currency)):offerFiat(trade)} ${trade.fiat_currency}`;
          const methods = method && view.methods.includes(method) ? [method, ...view.methods.filter(id => id !== method)] : view.methods;
          return <article key={trade.id} data-offer-id={trade.id}>
            <button type="button" className="market-row" data-side={side} onClick={() => onOpen(trade,method && methods.includes(method)?method:undefined)}>
              <span className="market-side"><DirectionIcon aria-hidden="true" />{side === "manage" ? "Manage" : side === "buy" ? "Buy" : "Sell"}<span className="sr-only">{side === "manage" ? " offer" : " Bitcoin"}</span></span>
              <strong className="market-amount">{amount}</strong>
              <OfferMethods methods={methods} />
              <span className="market-premium"><span className="sr-only">Premium </span>{premiumPercent(view.premiumBps)}</span>
              <span className="market-expiry"><ListingClock compact end={view.publicUntil} now={now}/></span>
              {own && side !== "manage" && <span className="sr-only">Manage offer</span>}
              <ChevronRight className="market-review" aria-hidden="true" />
            </button>
          </article>;
        })}
      </div>}
      {!shown.length && page.loaded && !page.error && (
        <Empty title={filtered ? "No matching offers" : "No open offers"} action={onCreate&&<Button onClick={onCreate}>Create offer</Button>}>
          {page.next ? "Load more offers to check the remaining results." : filtered ? (onCreate?"Try other filters or create your own offer.":"Try other filters.") : onCreate?"Create an offer to get started.":undefined}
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
  showEmpty = true,
  at,
}: {
  trades: Trade[];
  actorFor: (trade: Trade) => string | undefined;
  onOpen: (trade: Trade) => void;
  onClose: (trade: Trade, action?:"renew") => void;
  availability: OfferAvailability;
  page: ListPage;
  onMore: () => void;
  showEmpty?: boolean;
  at?: number;
}) {
  const clock = useOfferClock(trades,at);
  const now = at ?? clock;
  const [deleting, setDeleting] = useState<Trade>();
  const own = trades.filter(
    (trade) => ownOffer(trade, actorFor(trade)) && !inactiveDraft(trade, now, offerDisplay(trade)),
  );
  const groups = [
    { title: "Your public offers", trades: own.filter(wasPublished) },
    { title: "Unpublished offers", trades: own.filter(trade => !wasPublished(trade)) },
  ];
  const section = useRef<HTMLElement>(null);
  const order = useRef<string[]>([]);
  const focused = useRef<{ id: string; node: HTMLElement } | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = order.current;
    order.current = groups.flatMap(group => group.trades.map(trade => trade.id));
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
      root;
    target.focus();
  });
  const changed = trades.filter((trade) => {
    const state = availability.state(trade.id);
    return (
      trade.maker === actorFor(trade) &&
      !ownOffer(trade, actorFor(trade)) &&
      (state?.pending || state?.unknown || state?.error)
    );
  });
  return (
    <section
      ref={section}
      className="trade-index"
      aria-label="Offer management"
      tabIndex={-1}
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
      {groups.map(group => group.trades.length > 0 && (
        <section key={group.title} className="managed-offers" aria-label={group.title}>
          <h2>{group.title}</h2>
          {group.trades.map((trade) => {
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
                  {trade.state==="listed" && view.publicUntil ? <ListingClock end={view.publicUntil} now={now}/> : <span>{offerStatus(trade, now)}</span>}
                  <strong>
                    {trade.state === "draft"
                      ? view.renewing?"Renewing offer…":"Deposit not locked"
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
                  {expiredOffer(trade,now,view)&&<Button variant="quiet" disabled={state?.pending||state?.unknown}
                    onClick={()=>onClose(trade,"renew")}>Renew offer</Button>}
                  {["listed", "paused"].includes(trade.state) && (
                    <Button
                      variant="quiet"
                      disabled={state?.pending || state?.unknown}
                      onClick={() => onClose(trade)}
                    >
                      {expiredOffer(trade,now,view)?"Withdraw now":"Close offer"}
                    </Button>
                  )}
                </div>
              </article>
            );
          })}
        </section>
      ))}
      {showEmpty && !own.length && !changed.length && page.loaded && !page.error && (
        <Empty title={page.next ? "No offers in loaded trades" : "No offers yet"}>
          {page.next ? "Load more trades to continue checking your offers." : "Your public and unpublished offers appear here."}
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
  offer = false,
}: {
  trade: Trade;
  actor?: string;
  onOpen: () => void;
  offer?: boolean;
}) {
  const now = useNow(offer ? 30000 : 0);
  const parsed = trade.details ? (JSON.parse(trade.details) as TradeDetails) : undefined;
  const people = tradePeople(trade, actor, parsed);
  return (
    <button
      type="button"
      className="trade-history-row"
      data-activity-trade={trade.id}
      onClick={onOpen}
    >
      <span className="history-personas" aria-label={offer ? undefined : "You and your trading partner"}>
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
        {offer ? <small>
          {offerFiat(trade)} {trade.fiat_currency} · {sats(trade.maker_bond_sats)} sats locked
        </small> : <small>
          {fiat(trade.fiat_minor, trade.fiat_currency)} {trade.fiat_currency} ·{" "}
          {estimatedTrade(trade) ? "≈ " : ""}
          {sats(trade.principal_sats)} sats · {trade.id.slice(-6)}
        </small>}
      </span>
      <span className="status-label" data-tone={statusTone(trade)}>{offer ? offerStatus(trade, now) : tradeStatus(trade, actor, parsed)}</span>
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
