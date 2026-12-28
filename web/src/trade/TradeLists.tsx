import {useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from "react";
import {ArrowUpDown,ChevronDown,ChevronRight,Clock3,Handshake,Settings2,SlidersHorizontal,X} from "lucide-react";
import {MarketArrow,marketArrowPress} from "../ui/MarketArrow";
import {ActivityDays,ActivityTime} from "../ui/ActivityDates";
import type {Trade} from "../protocol";
import {sats} from "../protocol";
import {Button,Dialog,Empty,HelpTip,Notice} from "../ui/controls";
import {Persona,PersonaName} from "../ui/Persona";
import {freshRate} from "./rates";
import {fiat,quotedOfferRange,type ExchangeRate,currencies,paymentMethodLabel,expiredOffer,premiumPercent} from "./catalog";
import type {TradeDetails} from "./model";
import {listingDisplay} from "./listings";
import {offerActions,savedOfferChange,type AvailabilityState} from "./offer-actions";
import {ListingClock,tradePaymentSummary} from "./TradeNavigation";
import {participantRole,readTradeDetails,sameReviewTerms} from "./lifecycle";
import {MethodAsset,PaymentMethodFilter,premiumExplanation} from "./PaymentMethod";
import {matchesPaymentFilter} from "./payment-id";
import {useNow} from "../ui/time";
import {activityAction,closedTrade,currentFeedback,estimatedTrade,historyOrder,statusTone,tradeEventTime,tradePeople,tradeStatus,tradeTitle} from "./view";
import type {Attention} from "./attention";
import type {WalletReply,WalletState} from "../wallet/types";

export type OfferAction=AvailabilityState["action"];
type AvailabilityActions={tradeAction:(request:{trade:Trade;action:OfferAction;retryRevision?:string})=>Promise<WalletReply>};
export function useOfferAvailability(actions:AvailabilityActions,onTrade:(trade:Trade)=>void,scope?:string,
  retained:NonNullable<WalletReply["pendingAvailability"]>=[]){
  const [rows,setRows]=useState<Record<string,AvailabilityState>>({});
  const lifetime=useRef({scope}),current=useRef({actions,onTrade});current.current={actions,onTrade};
  if(lifetime.current.scope!==scope)lifetime.current={scope};
  useEffect(()=>setRows({}),[scope]);
  const active=useRef(new Set<string>());
  const state=(id:string):AvailabilityState|undefined=>rows[id]??savedOfferChange(id,retained);
  async function change(trade:Trade,action:OfferAction){
    const session=lifetime.current,key=`${scope}:${trade.id}`;
    if(active.current.has(key))return;
    const retryRevision=state(trade.id)?.retryRevision;
    active.current.add(key);setRows(old=>({...old,[trade.id]:{action,pending:true}}));
    try{
      const result=await current.current.actions.tradeAction({trade,action,retryRevision});
      if(lifetime.current!==session)return;
      if(result.trade)current.current.onTrade(result.trade);
      const row:AvailabilityState=savedOfferChange(trade.id,result.pendingAvailability)??
        {action,pending:false,error:result.availabilityFailure};
      setRows(old=>({...old,[trade.id]:row}));
    }catch(error){
      if(lifetime.current!==session)return;
      // A retry after reply loss must never start a new action on a later revision.
      setRows(old=>({...old,[trade.id]:{action,pending:false,unknown:true,retryRevision:retryRevision??trade.revision,
        error:error instanceof Error?error.message:"The result is unknown. Retry the saved action."}}));
    }finally{active.current.delete(key);}
  }
  return {change,state};
}
export type OfferAvailability=ReturnType<typeof useOfferAvailability>;
export const isOffer=(trade:Trade)=>["draft","listed","paused","withdrawing"].includes(trade.state);
export const ownOffer=(trade:Trade,actor?:string)=>trade.maker===actor&&isOffer(trade);
export const wasPublished=(trade:Trade)=>trade.state==="listed"||!!offerDisplay(trade).publicUntil;
type ListPage={next?:string;loading:boolean;loaded:boolean;error:string};
function ListContinuation({page,onMore,label="trades"}:{page:ListPage;onMore:()=>void;label?:string}){
  return <>{page.error&&<Notice tone="danger">{page.error}</Notice>}
    {(page.next||page.error)&&<Button className="load-more" disabled={page.loading} onClick={onMore}>
      {page.loading?`Loading ${label}...`:page.error?`Retry ${label}`:`More ${label}`}</Button>}
  </>;
}
const actionLabels={
  discard:{ready:"Delete draft",pending:"Deleting draft…",status:"Deleting this unfunded draft…",retry:"The deletion result is unknown. Retry the saved action."},
  pause:{ready:"Pause offer",pending:"Pausing...",status:"Pausing this offer...",retry:"Checking whether your offer paused. Retry the saved action to check its result."},
  resume:{ready:"Resume offer",pending:"Resuming...",status:"Checking the deposit before resuming...",retry:"Checking whether your offer resumed. Retry the saved action to check its result."},
};
export function OfferAvailabilityControls({trade,availability,offer,onDiscard}:{
  trade:Trade;availability:OfferAvailability;offer:ReturnType<typeof offerActions>;onDiscard?:()=>void;
}){
  const state=availability.state(trade.id);
  const confirmDiscard=offer.discard?onDiscard:undefined;
  const action=confirmDiscard?"discard":offer.change;
  if(!action&&!state?.error)return null;
  const label=action&&actionLabels[action];
  const status=state?.pending?label?.status:state?.unknown?label?.retry:state?.error;
  // Keep the dialog opener mounted through pending and retry states so the
  // list can move focus to the next offer when this row disappears.
  return <div className="offer-availability">
    {action&&label&&<Button variant={action==="discard"?"quiet":"secondary"} aria-disabled={state?.pending||undefined} aria-busy={state?.pending||undefined}
      onClick={()=>{
        if(state?.pending)return;
        if(confirmDiscard)confirmDiscard();
        else void availability.change(trade,action);
      }}>
      {state?.pending?label.pending:state?.unknown?"Check saved result":label.ready}
    </Button>}
    {status&&<p role="status" className="caption">{status}</p>}
  </div>;
}
// Presentation only. Immutable rows share a small projection for as long as
// they are displayed. Execution still consumes the original signed trade.
const displays=new WeakMap<Trade,NonNullable<Trade["listing_display"]>&{terms?:TradeDetails}>();
function offerDisplay(trade:Trade){
  let view=displays.get(trade);
  if(!view){
    const terms=trade.details?readTradeDetails(trade):undefined;
    view={...(trade.listing_display??listingDisplay(terms??{})),terms};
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
  return <span className="market-method">{methods.map(id=><span key={id} className="payment-method-label"><MethodAsset id={id}/>{paymentMethodLabel(id)}</span>)}</span>;
}
function OfferAmount({trade}:{trade:Trade}){
  const {premiumBps,methods}=offerDisplay(trade);
  return <div className="offer-summary">
    <strong>{offerFiat(trade)} <small>{trade.fiat_currency}</small></strong>
    <small className="offer-fiat">Premium {premiumPercent(premiumBps)}</small>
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

function MarketFilters({filter,onFilter,onOwnOffers,page,count}:{
  filter:MarketFilter;
  onFilter:(filter:MarketFilter)=>void;
  onOwnOffers?:()=>void;
  page:ListPage;
  count:number;
}){
  const {direction,currency,method,premium,sort}=filter;
  const [open,setOpen]=useState(false);
  const panelID=useId(),premiumID=useId();
  const toggle=useRef<HTMLButtonElement>(null);
  // Direction and sort always have their own visible controls. Count only
  // criteria inside Filters, including an explicit 0% ceiling.
  const applied=[
    {key:"currency",label:currency},
    {key:"method",label:paymentMethodLabel(method)},
    {key:"premium",label:premium!==""?`Max ${premium}%`:""},
  ].filter(item=>item.label);
  const filtered=direction!=="all"||applied.length>0;
  const resultLabel=filtered ? (count===1?"match":"matches") : (count===1?"offer":"offers");
  const clear=<Button variant="quiet" className="market-clear" disabled={!applied.length} aria-label="Clear filters" onClick={()=>{
    onFilter({...defaultMarketFilter,direction,sort});
    toggle.current?.focus();
  }}>Clear</Button>;
  return <div className="market-controls" onKeyDown={event=>{
    if(open&&event.key==="Escape"){
      event.stopPropagation();
      setOpen(false);
      toggle.current?.focus();
    }
  }}>
    <div className="market-toolbar">
      <div className="market-directions" role="group" aria-label="Trade direction">
        {(["all","buy","sell"] as const).map(value => <Button key={value} variant="quiet" aria-pressed={direction === value}
          onClick={() => onFilter({ ...filter, direction:value })}>
          <span>
            {value === "all" ? "All" : value === "buy" ? "Buy" : "Sell"}
            <span className="market-direction-suffix">{value === "all" ? " offers" : " BTC"}</span>
          </span>
        </Button>)}
      </div>
      {onOwnOffers && <Button variant="quiet" className="market-own-offers" onClick={onOwnOffers}>Your offers<ChevronRight aria-hidden="true"/></Button>}
      <div className="market-results">
        <p role="status" className="caption">
          {!page.loaded && page.loading ? "Loading…" : page.loaded && <>
            {count} {resultLabel}
            {page.next && <span className={filtered?"sr-only":"market-loaded"}>{filtered?" in loaded offers":" loaded"}</span>}
          </>}
        </p>
        <label className="market-sort">
          <ArrowUpDown aria-hidden="true"/>
          <select aria-label={page.next ? "Sort loaded offers" : "Sort offers"} value={sort}
            onChange={e => onFilter({ ...filter, sort:e.target.value as MarketSort })}>
            {Object.entries(marketSorts).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <Button variant="quiet" className="market-filter-toggle" ref={toggle} aria-expanded={open}
          aria-controls={open?panelID:undefined} onClick={()=>setOpen(!open)}>
          <SlidersHorizontal aria-hidden="true"/>
          Filters{applied.length>0 && ` (${applied.length})`}
          <ChevronDown aria-hidden="true"/>
        </Button>
      </div>
    </div>
    {open ? <div className="market-filters" id={panelID} role="group" aria-label="Filter offers">
      <label className="market-filter-field">Currency
        <span className="market-select">
          <select aria-label="Filter currency" value={currency} onChange={e => onFilter({ ...filter, currency:e.target.value })}>
            <option value="">All currencies</option>
            {currencies.map(c => <option key={c.code} value={c.code}>{c.code}</option>)}
          </select>
          <ChevronDown aria-hidden="true" />
        </span>
      </label>
      <div className="market-filter-field">
        <div className="help-label">
          <label htmlFor={premiumID}>Max premium</label>
          <HelpTip label="maximum premium">{premiumExplanation} At 0%, this filter shows only offers at or below the market rate.</HelpTip>
        </div>
        <span className="market-premium-input">
          <input id={premiumID} aria-label="Maximum premium (%)" type="number" min="-99.99" max="999" step="0.01" placeholder="Any"
            value={premium} onChange={e => onFilter({ ...filter, premium:e.target.value })} />
          <span aria-hidden="true">%</span>
        </span>
      </div>
      <div className="market-method-filter">
        <label className="market-filter-field">Payment method
          <span className="market-select">
            <PaymentMethodFilter aria-label="Filter payment method" currency={currency} empty="All methods"
              value={method} onChange={e => onFilter({ ...filter, method:e.target.value })}/>
            <ChevronDown aria-hidden="true" />
          </span>
        </label>
        {clear}
      </div>
    </div> : applied.length>0 && <div className="market-applied" role="group" aria-label="Active filters">
      {applied.map(({key,label})=><Button key={key} variant="quiet" aria-label={`Remove ${label} filter`}
        onClick={()=>{
          onFilter({...filter,[key]:""});
          toggle.current?.focus();
        }}>{label}<X aria-hidden="true"/></Button>)}
      {applied.length>1 && clear}
    </div>}
  </div>;
}

function useOfferClock(trades:Trade[],at?:number){
  const current=at??Date.now();
  let next:number|undefined;
  for(const trade of trades){
    if(!isOffer(trade))continue;
    const display=offerDisplay(trade);
    const end=trade.state==="draft"?display.terms?.draftExpiresAt:display.publicUntil;
    if(end&&end*1000>current&&(next===undefined||end*1000<next))next=end*1000;
  }
  return useNow(at===undefined&&trades.length?30000:0,next);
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
  const offers = trades.flatMap(trade => {
    const view = offerDisplay(trade);
    const preferredMethod = method ? view.methods.find(id => matchesPaymentFilter(id,method)) : undefined;
    if ((currency && trade.fiat_currency !== currency) || expiredOffer(trade, now, view) ||
        (method && !preferredMethod) || (view.premiumBps ?? 0) > ceiling) return [];
    const actor = actorFor(trade);
    const title = tradeTitle(trade, actor);
    const side: "buy" | "sell" | "manage" = title.startsWith("Buy ") ? "buy" : title.startsWith("Sell ") ? "sell" : "manage";
    if (direction !== "all" && side !== direction) return [];
    return [{trade, view, side, preferredMethod, own:actor === trade.maker}];
  });
  const currencySet=[...new Set(offers.map(({trade})=>trade.fiat_currency))].sort().join(",");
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
  const shown = offers.flatMap(offer => {
    const {trade,view}=offer;
    const rate=rates[trade.fiat_currency];
    const priced=rate&&freshRate(rate,now)&&view.minimumFiat&&trade.maximum_fiat_minor;
    const range=priced?quotedOfferRange(view.minimumFiat!,trade.maximum_fiat_minor!,rate,view.premiumBps??0,trade.maker_bond_sats,trade.maker_role==="seller",trade.economics):undefined;
    if(priced&&!range&&!offer.own)return [];
    return [{...offer,range}];
  });
  if (sort === "expiry") shown.sort((a,b) => (a.view.publicUntil ?? Infinity) - (b.view.publicUntil ?? Infinity));
  if (sort === "premiumLow" || sort === "premiumHigh") {
    const sign = sort === "premiumLow" ? 1 : -1;
    shown.sort((a,b) => sign * ((a.view.premiumBps ?? 0) - (b.view.premiumBps ?? 0)));
  }
  return (
    <section aria-label="Open offers" className="trade-index">
      <MarketFilters filter={filter} onFilter={onFilter} onOwnOffers={onOwnOffers} page={page} count={shown.length}/>
      {shown.length > 0 && <div className="market-book">
        <div className="market-columns">
          <span>Side</span>
          <span className="market-number">Fiat amount</span>
          <span className="market-number">
            <HelpTip label="premium" triggerText="Premium">{premiumExplanation} At 0%, the offer uses the market rate.</HelpTip>
          </span>
          <span>Payment method</span>
          <span className="market-number">Listing time</span>
        </div>
        {shown.map(({trade,view,side,range,own,preferredMethod}) => {
          const amount = range ? (range.minimum===range.maximum ? fiat(range.maximum,trade.fiat_currency) :
            fiat(range.minimum,trade.fiat_currency)+"–"+fiat(range.maximum,trade.fiat_currency)) : offerFiat(trade);
          const remaining = view.publicUntil ? view.publicUntil*1000-now : 0;
          const endingSoon = trade.state==="listed" && remaining>0 && remaining<=15*60_000;
          const methods = preferredMethod ? [preferredMethod, ...view.methods.filter(id => id !== preferredMethod)] : view.methods;
          return <article key={trade.id} data-offer-id={trade.id}>
            <button type="button" className="market-row" data-side={side} data-own={own||undefined} {...(side !== "manage" && marketArrowPress)}
              onClick={() => onOpen(trade,preferredMethod)}>
              <span className="market-direction">
                <span className="market-side">
                  {side === "manage" ? <Settings2 aria-hidden="true" /> : <MarketArrow side={side} />}
                  {side === "manage" ? "Manage" : side === "buy" ? "Buy" : "Sell"}
                  <span className="sr-only">{side === "manage" ? " offer" : " Bitcoin"}</span>
                </span>
                {own && <span className="market-owner">Your offer</span>}
              </span>
              <span className="market-price">
                <strong className="market-amount">{amount} <span className="market-currency">{trade.fiat_currency}</span></strong>
                <span className="market-premium">
                  <span className="sr-only">Premium </span>{premiumPercent(view.premiumBps)}
                  <small aria-hidden={!view.premiumBps}>{!view.premiumBps ? "At market" : view.premiumBps > 0 ? "Above market" : "Below market"}</small>
                </span>
              </span>
              <OfferMethods methods={methods} />
              <span className="market-expiry" data-ending-soon={endingSoon||undefined}><ListingClock compact end={view.publicUntil} now={now}/></span>
              {own && side !== "manage" && <span className="sr-only">Manage offer</span>}
              <ChevronRight className="market-review" aria-hidden="true" />
            </button>
          </article>;
        })}
      </div>}
      {!shown.length && page.loaded && !page.error && (
        <Empty title={filtered ? "No matching offers" : "No open offers"}
          action={onCreate&&<Button onClick={onCreate}>Create offer</Button>}>
          {page.next ? "Load more offers to check the remaining results." :
            filtered ? (onCreate?"Try other filters or create your own offer.":"Try other filters.") :
            onCreate ? "Create an offer to get started." : "New offers will appear here with prices and payment methods."}
        </Empty>
      )}
      <ListContinuation page={page} onMore={onMore} label="offers" />
    </section>
  );
}

export function OwnedOffers({
  trades,
  tradeFeedback,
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
  tradeFeedback?:WalletState["tradeFeedback"];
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
  const own=trades.flatMap(trade=>{
    const actor=actorFor(trade);
    if(!ownOffer(trade,actor))return [];
    const state=availability.state(trade.id),view=offerDisplay(trade);
    const feedback=trade.state==="draft"?currentFeedback(trade,{tradeFeedback},true):undefined;
    const publication=feedback?.pending&&feedback.intent==="publish"?feedback:undefined;
    const offer=offerActions(trade,actor,{terms:view.terms,now,availability:state,pending:!!publication});
    return offer.draftInactive&&!publication?[]:[{trade,view,state,offer,publication}];
  });
  const currentDraft=deleting&&own.find(row=>row.offer.discard&&sameReviewTerms(row.trade,deleting))?.trade;
  useEffect(()=>{if(deleting&&!currentDraft)setDeleting(undefined);},[deleting,currentDraft]);
  const groups = [
    { title: "Publishing", rows: own.filter(row=>row.publication) },
    { title: "Your public offers", rows: own.filter(({trade,publication})=>!publication&&wasPublished(trade)) },
    { title: "Unpublished offers", rows: own.filter(({trade,publication})=>!publication&&!wasPublished(trade)) },
  ];
  const section = useRef<HTMLElement>(null);
  const order = useRef<string[]>([]);
  const focused = useRef<{ id: string; node: HTMLElement } | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = order.current;
    order.current = groups.flatMap(group => group.rows.map(({trade}) => trade.id));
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
              <OfferAvailabilityControls trade={trade} availability={availability}
                offer={offerActions(trade,actorFor(trade),{now,availability:state})} />
            )}
            <Button variant="quiet" onClick={() => onOpen(trade)}>
              Open trade
            </Button>
          </Notice>
        );
      })}
      {groups.map(group => group.rows.length > 0 && (
        <section key={group.title} className="managed-offers" aria-label={group.title}>
          <h2>{group.title}</h2>
          {group.rows.map(({trade,view,state,offer,publication}) => {
            const draft=trade.state==="draft";
            const open=<Button variant="quiet" disabled={state?.pending} onClick={()=>onOpen(trade)}>
              {publication?"View progress":draft?"Continue":"Open offer"}
            </Button>;
            return (
              <article className="managed-offer" data-owned-offer={trade.id} key={trade.id}>
                <div className="offer-person">
                  <strong>{trade.maker_role === "buyer" ? "Buy Bitcoin" : "Sell Bitcoin"} <small>· {trade.id.slice(-6)}</small></strong>
                  <Persona publicKey={trade.maker} appearance={view.appearance} name="short" tint />
                </div>
                <OfferAmount trade={trade} />
                {publication?<div className="offer-state" role="status">{publication.stage}</div>:<div className="offer-state">
                  {trade.state==="listed" && view.publicUntil ? <ListingClock end={view.publicUntil} now={now}/> : <span>{offerStatus(trade, now)}</span>}
                  <strong>
                    {trade.state === "draft"
                      ? view.terms?.rollover?"Renewing offer…":"Deposit not locked"
                      : `${sats(trade.maker_bond_sats)} sats locked`}
                  </strong>
                </div>}
                <div className="offer-actions">
                  {draft&&open}
                  <OfferAvailabilityControls trade={trade} availability={availability} offer={offer} onDiscard={()=>setDeleting(trade)}/>
                  {!draft&&open}
                  {offer.renew&&<Button variant="quiet" disabled={offer.renew.disabled}
                    onClick={()=>onClose(trade,"renew")}>Renew offer</Button>}
                  {offer.withdraw && (
                    <Button
                      variant="quiet"
                      disabled={offer.withdraw.disabled}
                      onClick={() => onClose(trade)}
                    >
                      {offer.withdraw.review?"Close offer":"Withdraw now"}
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
        open={!!currentDraft}
        onClose={() => setDeleting(undefined)}
        title="Delete draft?"
        description="This offer has no reserved funding."
        footer={
          <div className="action-row">
            <Button onClick={() => setDeleting(undefined)}>Keep draft</Button>
            <Button
              variant="primary"
              onClick={() => {
                if(currentDraft&&offerActions(currentDraft,actorFor(currentDraft),{
                  now:at,availability:availability.state(currentDraft.id),
                }).discard)void availability.change(currentDraft,"discard");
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

// A reminder is display context only. Use the room's actual payment window,
// never infer a countdown from the offer duration or the chat deadline.
function TradeStatus({trade, actor, parsed, attention, offer, highlight}:{
  trade:Trade; actor?:string; parsed?:TradeDetails; attention?:Attention; offer:boolean; highlight:boolean;
}) {
  const statement = attention?.reminder?.kind === "statement_due";
  const end = (highlight || statement) && attention?.deadline ? new Date(attention.deadline * 1000) : undefined;
  const now = useNow(offer || end ? 30_000 : 0, end?.getTime());
  const deadline = end && end.getTime() > now ? end : undefined;
  const payment = attention?.reminder?.kind === "payment_due";
  const label = offer ? offerStatus(trade, now) : attention?.label ?? tradeStatus(trade, actor, parsed);
  const tone = attention ? attention.rank === 0 || deadline ? "caution" : attention.rank === 5 ? "neutral" : "accent" : statusTone(trade);
  return <span className="status-label" data-tone={tone}>
    {deadline && <Clock3 aria-hidden="true"/>}
    <span>{label}{(payment || statement) && deadline && <> <time dateTime={deadline.toISOString()}>
      {deadline.toLocaleString(undefined, {
        ...(deadline.toDateString() === new Date(now).toDateString() ? {} : {month:"short", day:"numeric"}),
        hour:"numeric", minute:"2-digit"
      })}
    </time></>}</span>
  </span>;
}

export function TradeListRow({
  trade,
  actor,
  onOpen,
  offer = false,
  attention,
  highlight = false,
  home = false,
  hideAmounts = false,
  history = false,
}: {
  trade: Trade;
  actor?: string;
  onOpen: () => void;
  offer?: boolean;
  attention?: Attention;
  highlight?: boolean;
  home?: boolean;
  hideAmounts?: boolean;
  history?: boolean;
}) {
  const parsed = useMemo(() => trade.details ? JSON.parse(trade.details) as TradeDetails : undefined, [trade.details]);
  const people = tradePeople(trade, actor, parsed);
  const closed = closedTrade(trade, actor, parsed);
  const myTurn = attention && attention.rank < 5;
  const action = activityAction(trade, actor);
  // The receipt and history show the agreed principal. Wallet payments shows
  // the observed balance change, which can include fees or a dispute award.
  const completedRole = history && trade.state === "completed" ? participantRole(trade, actor) : undefined;
  const principalSign = completedRole === "buyer" ? "+" : completedRole === "seller" ? "−" : "";
  const partner = home && people.own ? people.peer : undefined;
  const payment = home && tradePaymentSummary(parsed ?? trade.listing_display);
  const status = <TradeStatus {...{trade, actor, parsed, attention, offer, highlight}} />;
  return (
    <button
      type="button"
      className={highlight ? "trade-history-row is-priority" : "trade-history-row"}
      data-activity-trade={trade.id}
      onClick={onOpen}
    >
      <span className="history-personas" aria-label={!partner && people.own && people.peer ? "You and your trading partner" : undefined}>
        {partner ? <Persona publicKey={partner.actor} appearance={partner.appearance} name={false} tint
          mood={closed ? "serene" : myTurn ? "curious" : "attentive"} /> : people.own ? <>
          <Persona publicKey={people.own.actor} appearance={people.own.appearance} name={false} tint
            facing={people.peer ? "right" : undefined}
            mood={closed ? "serene" : myTurn ? "attentive" : "curious"} />
          {people.peer && <Persona publicKey={people.peer.actor} appearance={people.peer.appearance}
            name={false} tint facing="left" mood={closed ? "serene" : myTurn ? "curious" : "attentive"} />}
        </> : offer && trade.listing_display?.appearance ?
          <Persona publicKey={trade.maker} appearance={trade.listing_display.appearance} name={false} tint /> :
          // History summaries omit appearance seeds. Never invent a face from an actor key.
          <Handshake aria-hidden="true" />}
      </span>
      <span className="trade-row-action">
        {home ? <>
          {status}
          <span className="home-trade-label">
            {partner && <><PersonaName publicKey={partner.actor} appearance={partner.appearance} short/> · </>}
            {action}
            {payment && <> · {payment}</>}
            <span className="sr-only"> · Trade ID {trade.id.slice(-6)}</span>
          </span>
        </> : <>
          <strong>{action} <small><span aria-hidden="true">· </span><span className="sr-only">Trade ID </span>{trade.id.slice(-6)}</small></strong>
          {history ? <span className="trade-history-status">
            {status}<ActivityTime at={tradeEventTime(trade)}/>
          </span> : status}
        </>}
      </span>
      <span className="trade-row-amount">
        {hideAmounts ? <span aria-label="Amounts hidden">•••••</span> : <>
          <strong>{offer ? offerFiat(trade) : fiat(trade.fiat_minor, trade.fiat_currency)} {trade.fiat_currency}</strong>
          <small>{offer ? `${sats(trade.maker_bond_sats)} sats locked` :
            `${principalSign || (estimatedTrade(trade) ? "≈ " : "")}${sats(trade.principal_sats)} sats`}</small>
        </>}
      </span>
      {home && <ChevronRight className="home-trade-arrow" aria-hidden="true"/>}
    </button>
  );
}

export function TradeList({
  trades,
  actorFor,
  priorities,
  onOpen,
  page,
  onMore,
  history = false,
  emptyAction,
  showContinuation = true,
}: {
  trades: Trade[];
  priorities?: ReadonlyMap<string,Attention>;
  actorFor: (trade: Trade) => string | undefined;
  onOpen: (trade: Trade) => void;
  page: ListPage;
  onMore: () => void;
  history?: boolean;
  emptyAction?: ReactNode;
  showContinuation?: boolean;
}) {
  const entries=useMemo(()=>history?trades.slice().sort(historyOrder):trades,[history,trades]);
  const row = (trade: Trade) => <TradeListRow
    key={trade.id}
    trade={trade}
    actor={actorFor(trade)}
    attention={priorities?.get(trade.id)}
    onOpen={() => onOpen(trade)}
    history={history}
  />;
  return (
    <section className="trade-index" aria-label={history ? "Trade history" : "In progress"}>
      {!history && <h2>In progress</h2>}
      {!page.loaded && page.loading && <p role="status">Loading trades...</p>}
      <div className="trade-history-list">
        {history ? <ActivityDays items={entries} timestamp={tradeEventTime}>{row}</ActivityDays> : entries.map(row)}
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
