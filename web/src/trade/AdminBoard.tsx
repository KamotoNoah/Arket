import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { components } from "../api.gen";
import { Button, Disclosure, Field, HelpTip, Notice, Tabs } from "../ui/controls";
import { ArrowUpRight, RefreshCw, Search } from "lucide-react";
import { Persona } from "../ui/Persona";
import { PlatformMark } from "../ui/Brand";
import { CopyOutpoint } from "../ui/CopyOutpoint";
import {fiat} from "../protocol";

export type AdminSnapshot = components["schemas"]["AdminSnapshot"];
type View = "disputes" | "trades" | "activity" | "logs";
type BoardQuery = { view: View; after: string; filter: string; search?: string;
  state?: string; action?: string; from?: string; until?: string; method?: string;trade_id?:string };
export type AdminQuery=Omit<BoardQuery,"view">&{view:View|"trade"};
const views: { value: View; label: string }[] = [
  { value: "disputes", label: "Disputes" }, { value: "trades", label: "All trades" },
  { value: "activity", label: "Activity" }, { value: "logs", label: "Request logs" },
];
const states = ["draft", "listed", "paused", "matched", "funded", "payment_sent", "releasing", "completed",
  "withdrawing", "withdrawn", "cancelling", "refunding", "refunded", "disputed", "adjudicating", "resolved"];
export const stateLabel = (state: string) => ({
  disputed: "Disputed", adjudicating: "Settlement pending", resolved: "Resolved",
  payment_sent: "Payment reported", listed: "Open offer", paused: "Paused", draft: "Draft",
}[state] ?? state.replaceAll("_", " "));
const actions: Record<string, string> = {
  draft: "Offer drafted", publish: "Offer publication", match: "Offer taken", pair_bond: "Publication bond paired",
  funding: "Funding prepared", lock: "Funds locked", payout: "Payout approved", replace_payout: "Renewed payout approved", paid: "Payment reported",
  release: "Release authorized", withdraw: "Offer withdrawn", cancel: "Cancellation requested", cancel_early:"Early cancellation approved", return_cancelled:"Independent return approved",
  decline: "Cancellation declined", retract: "Cancellation retracted", refund: "Refund approved",
  prepared: "Payout preparation saved", complete: "Outcome observed", chat: "Message sent", case_reply: "Arbiter replied",
  dispute: "Dispute opened", renew_escrow: "Escrow renewal approved", evidence: "Statement submitted", accept_ruling: "Ruling accepted",
  bitcoin: "Unilateral exit authorized", handoff_bitcoin: "Coordinator received the unilateral exit payout",
  review: "Case reviewed", ruling: "Ruling issued", admin: "Dashboard queried",
};
const time = (value: string) => new Date(value).toLocaleString();
const short = (value: string) => `${value.slice(0, 8)}…${value.slice(-6)}`;
const defaults = (view: View): BoardQuery => ({ view, after: "", filter: view === "disputes" ? "open" : "" });
function AwaitingReplies({roles}:{roles?:string[]}) {
  if(!roles?.length)return null;
  const both=roles.includes("buyer")&&roles.includes("seller");
  return <p className="caption admin-reply-needed">
    {both?"Buyer and seller awaiting replies":roles.includes("buyer")?"Buyer awaiting reply":"Seller awaiting reply"}
  </p>;
}
function dayBoundary(day: string, end = false) {
  if (!day) return "";
  const date = new Date(`${day}T00:00:00`);
  if (end) date.setDate(date.getDate() + 1);
  return date.toISOString();
}

export function AdminBoard({ query, onSelect, disabled, revision }: {
  query: (value: AdminQuery) => Promise<AdminSnapshot>; onSelect?: (id: string) => void;
  disabled: boolean; revision: number;
}) {
  const [applied, setApplied] = useState<BoardQuery>(() => defaults("disputes")),
    [draft, setDraft] = useState<BoardQuery>(() => defaults("disputes")),
    [dates, setDates] = useState({ from: "", until: "" }),
    [snapshot, setSnapshot] = useState<AdminSnapshot>(),
    [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [selected,setSelected]=useState<string>();
  const returnTo=useRef<{element:HTMLElement;y:number}>(undefined);
  useLayoutEffect(()=>{if(!selected&&returnTo.current){const previous=returnTo.current;returnTo.current=undefined;scrollTo(0,previous.y);previous.element.focus({preventScroll:true});}},[selected]);
  function inspect(id:string){returnTo.current={element:document.activeElement as HTMLElement,y:scrollY};setSelected(id);}
  const version = useRef(0), view = applied.view;
  async function load(selected: BoardQuery, after = "") {
    const current = ++version.current;
    setBusy(true); setError("");
    try {
      const result = await query({ ...selected, after });
      if (current === version.current) setSnapshot(previous => after && previous ? {
        ...result, trades: [...previous.trades, ...result.trades],
        awaiting_replies:{...previous.awaiting_replies,...result.awaiting_replies},
        activity: [...previous.activity, ...result.activity], logs: [...previous.logs, ...result.logs],
      } : result);
    } catch (e) {
      if (current === version.current) setError(e instanceof Error ? e.message : "Dashboard could not load.");
    } finally { if (current === version.current) setBusy(false); }
  }
  useEffect(() => { void load(applied); return () => { version.current++; }; }, [applied, revision]);
  // Refresh the visible first page quietly. Preserve expanded pagination,
  // pending filters and the case being reviewed. No conversation text is read.
  useEffect(()=>{
    if(view!=="disputes"||disabled||busy||selected||!snapshot||snapshot.trades.length>50)return;
    const current=version.current;
    let stopped=false,reading=false;
    async function refresh(){
      if(stopped||reading||current!==version.current||document.visibilityState!=="visible")return;
      reading=true;
      try{
        const result=await query(applied);
        if(!stopped&&current===version.current)setSnapshot(result);
      }catch{/* Keep the last page until the next refresh. */}
      finally{reading=false;}
    }
    const timer=setInterval(refresh,30000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{stopped=true;clearInterval(timer);document.removeEventListener("visibilitychange",refresh);};
  },[view,disabled,busy,selected,snapshot,query,applied]);
  function select(value: BoardQuery) {
    version.current++; setSnapshot(undefined); setError(""); setDraft(value); setApplied(value); setDates({ from: "", until: "" });
  }
  const timeline = (search: string) => select({ ...defaults("activity"), search });
  const count = (states: string[]) => states.reduce((n, state) => n + Number(snapshot?.counts?.[state] ?? 0), 0);
  const rows = snapshot ? view === "activity" ? snapshot.activity.length : view === "logs" ? snapshot.logs.length : snapshot.trades.length : 0;
  const change = (field: keyof AdminQuery, value: string) => setDraft(previous => ({ ...previous, [field]: value }));
  return <><section hidden={!!selected} className="admin-board" aria-label="Platform dashboard">
    <dl className="admin-totals" aria-label="Platform totals">
      <div><dt>Open disputes</dt><dd>{snapshot?.counts ? count(["disputed"]) : "—"}</dd></div>
      <div><dt>Settlement pending</dt><dd>{snapshot?.counts ? count(["adjudicating"]) : "—"}</dd></div>
      <div><dt>Resolved disputes</dt><dd>{snapshot?.counts ? count(["resolved"]) : "—"}</dd></div>
    </dl>
    <Tabs label="Dashboard views" items={views} value={view} onChange={id => select(defaults(id))} />
    <header className="admin-toolbar">
      <div><h2>{views.find(item => item.value === view)!.label}</h2>
        <p className="caption">{snapshot ? `Updated ${time(snapshot.captured_at)}` : busy ? "Loading platform records…" : "Platform records"}</p>
      </div>
      <Button disabled={busy} onClick={() => void load(applied)} aria-label="Refresh dashboard"><RefreshCw aria-hidden="true" />Refresh</Button>
    </header>
    <form className="admin-search" role="search" aria-label="Search dashboard" onSubmit={event => {
      event.preventDefault(); version.current++; setSnapshot(undefined);
      setApplied({ ...draft, search: draft.search?.trim(), from: dayBoundary(dates.from), until: dayBoundary(dates.until, true) });
    }}>
      <div className="admin-search-bar">
        <Field label="Search"><input type="search" maxLength={128} value={draft.search ?? ""} placeholder={view === "logs" ? "Route, actor, trade or error code" : view === "activity" ? "Trade, actor or command ID" : "Trade ID or participant key"} onChange={event => change("search", event.target.value)} /></Field>
        <Button type="submit" aria-label="Search"><Search aria-hidden="true" /><span>Search</span></Button>
        <Button variant="quiet" onClick={() => select(defaults(view))}>Clear</Button>
      </div>
      <Disclosure title="Filters">
        <div className="admin-filters">
          {view === "logs" && <Field label="Show"><select value={draft.filter} onChange={event => change("filter", event.target.value)}>
            <option value="">All requests</option><option value="errors">Errors only</option><option value="client_errors">Client errors (4xx)</option><option value="server_errors">Server errors (5xx)</option><option value="success">Successful requests</option>
          </select></Field>}
          {view !== "logs" && <Field label="Trade state"><select value={draft.state || draft.filter || ""} onChange={event => {
            const value=event.target.value;setDraft(previous=>({...previous,state:value==="open"?"":value,filter:value==="open"?"open":""}));
          }}>
            <option value="">Any state</option>{view !== "activity" && <option value="open">Open only</option>}{states.filter(state => view !== "disputes" || ["disputed", "adjudicating", "resolved"].includes(state)).map(state => <option key={state} value={state}>{stateLabel(state)}</option>)}
          </select></Field>}
          {(view === "activity" || view === "logs") && <>
            <Field label="Action"><select value={draft.action ?? ""} onChange={event => change("action", event.target.value)}><option value="">Any action</option>{Object.entries(actions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
            <Field label="From date"><input type="date" value={dates.from} max={dates.until || undefined} onChange={event => setDates(previous => ({ ...previous, from: event.target.value }))} /></Field>
            <Field label="Through date"><input type="date" value={dates.until} min={dates.from || undefined} onChange={event => setDates(previous => ({ ...previous, until: event.target.value }))} /></Field>
          </>}
          {view === "logs" && <Field label="Transport"><select value={draft.method ?? ""} onChange={event => change("method", event.target.value)}><option value="">Any request</option><option>NOSTR</option></select></Field>}
        </div>
        <Button type="submit">Apply filters</Button>
      </Disclosure>
    </form>
    {busy && <p role="status" className="caption">Updating records…</p>}
    {error && <Notice tone="danger">{error} <Button onClick={() => void load(applied)}>Try again</Button></Notice>}
    {snapshot && <>
      <p className="caption admin-result-count" role="status">{rows} {rows === 1 ? "record" : "records"} loaded{snapshot.next ? " · More available" : ""}{applied.search && draft.search !== applied.search ? ` · "${applied.search}"` : ""}</p>
      {(view === "disputes" || view === "trades") && <div className="admin-records">
        {snapshot.trades.length === 0 ? <p className="admin-empty">No trades match these filters.</p> : snapshot.trades.map(trade => <article className="admin-trade-row" key={trade.id}>
          <div><Button variant="quiet" className="admin-trade-link" onClick={()=>inspect(trade.id)}>Trade {trade.id.slice(-6)}<ArrowUpRight aria-hidden="true" /></Button><p className="caption">{trade.maker_role === "buyer" ? "Buy" : "Sell"} offer · Revision {trade.revision}</p><span className="admin-reference">{trade.id}</span>
            <AwaitingReplies roles={snapshot.awaiting_replies?.[trade.id]}/></div>
          <div className="admin-amount"><strong>{Number(trade.principal_sats).toLocaleString()} sats</strong><p className="caption">{stateLabel(trade.state)}</p></div>
          <div className="admin-row-actions">
            {onSelect&&["disputed", "adjudicating", "resolved"].includes(trade.state) && <Button disabled={disabled} onClick={() => onSelect(trade.id)}>Review case<ArrowUpRight aria-hidden="true" /></Button>}
            <Button variant="quiet" onClick={() => timeline(trade.id)}>View timeline</Button>
          </div>
          <details className="admin-row-details"><summary>Participants & references</summary><dl>
            <div><dt>Buyer key</dt><dd>{trade.maker_role === "buyer" ? trade.maker : trade.taker ?? "Not matched"}</dd></div>
            <div><dt>Seller key</dt><dd>{trade.maker_role === "seller" ? trade.maker : trade.taker ?? "Not matched"}</dd></div>
          </dl></details>
        </article>)}
      </div>}
      {view === "activity" && <>
        <div className="help-label"><p className="caption">Committed actions · newest first</p><HelpTip label="platform activity">These are committed platform actions, not proof of financial settlement. Actor and time remain unknown where they were not recorded.</HelpTip></div>
        <div className="admin-records">{snapshot.activity.length === 0 ? <p className="admin-empty">No actions match these filters.</p> : snapshot.activity.map(event => <article className="admin-event-row" key={event.seq}>
          <div><Button variant="quiet" className="admin-trade-link" onClick={()=>inspect(event.trade_id)}>{event.action ? actions[event.action] ?? event.action : event.kind === "chat_changed" ? "Chat updated" : "Trade updated"}<ArrowUpRight aria-hidden="true"/></Button>
            <p className="caption">{event.actor_role&&isPlatform(event.actor_role)&&<PlatformMark/>}{event.actor_role ? roleLabel(event.actor_role) : event.actor ? "Actor" : "Actor not recorded"}{event.actor ? ` · ${short(event.actor)}` : ""} · Trade {event.trade_id.slice(-6)}</p>
            {event.state && <p className="caption">{stateLabel(event.state)} · Revision {event.revision}</p>}
          </div>
          <div className="admin-event-time">{event.at ? <time dateTime={event.at} title={event.at}>{time(event.at)}</time> : <span className="caption">Time not recorded</span>}</div>
          <details className="admin-row-details"><summary>Action details</summary><dl>
            <div><dt>Trade ID</dt><dd>{event.trade_id}</dd></div>
            <div><dt>Authenticated actor</dt><dd>{event.actor ?? "Not recorded"}</dd></div>
            <div><dt>Command ID</dt><dd>{event.command_id ?? "Not recorded"}</dd></div>
            <div><dt>Event</dt><dd>{event.seq} · Revision {event.revision}</dd></div>
          </dl>{event.actor && <Button variant="quiet" onClick={() => timeline(event.actor!)}>All actions by this actor</Button>}</details>
        </article>)}</div>
      </>}
      {view === "logs" && <>
        <div className="help-label"><p className="caption">Latest 500 completed requests since {time(snapshot.logs_started_at)} · resets on restart</p><HelpTip label="request logs">Only authenticated actor keys and safe request metadata are recorded. Payment payloads, private messages and evidence contents are excluded.</HelpTip></div>
        <div className="admin-records">{snapshot.logs.length === 0 ? <p className="admin-empty">No requests match these filters.</p> : snapshot.logs.map(log => <article className="admin-log-row" key={log.seq}>
          <div><strong>{log.route.startsWith(`${log.method} `) ? log.route : `${log.method} ${log.route}`}</strong>
            <p className="caption">{log.action ? actions[log.action] ?? log.action : "API request"}{log.actor ? ` · ${short(log.actor)}` : " · No authenticated actor"}</p>
            <time className="caption" dateTime={log.at} title={log.at}>{time(log.at)}</time>
          </div><span className={log.status >= 400 ? "admin-log-error" : "caption"}>{log.status}</span><span className="admin-duration">{log.duration_ms} ms</span>
          <details className="admin-row-details"><summary>Request details</summary><dl>
            <div><dt>Authenticated actor</dt><dd>{log.actor ?? "Not authenticated"}</dd></div>
            {log.trade_id && <div><dt>Trade ID</dt><dd>{log.trade_id}</dd></div>}
            {log.code && <div><dt>Result code</dt><dd>{log.code}</dd></div>}
            <div><dt>Request</dt><dd>{log.seq}</dd></div>
          </dl>{log.trade_id && <><Button variant="quiet" onClick={()=>inspect(log.trade_id!)}>Inspect trade</Button><Button variant="quiet" onClick={() => timeline(log.trade_id!)}>View trade timeline</Button></>}</details>
        </article>)}</div>
      </>}
      {snapshot.next && <Button disabled={busy} onClick={() => void load(applied, snapshot.next)}>Load more</Button>}
    </>}
  </section>{selected&&<AdminTradeInspection id={selected} query={query} onClose={()=>setSelected(undefined)} onReview={onSelect?id=>{setSelected(undefined);onSelect(id);}:undefined} disabled={disabled}/>}</>;
}

type Inspection=components["schemas"]["AdminTrade"];
const sats=(value:string)=>`${BigInt(value).toLocaleString()} sats`;
const recordedSats=(value?:string)=>value===undefined?"Not recorded":sats(value);
const isPlatform=(role:string)=>role==="arbiter"||role==="coordinator";
const roleLabel=(role:string)=>isPlatform(role)?"Platform":role?role[0].toUpperCase()+role.slice(1):"Unknown actor";
function InspectorActor({actor,trade}:{actor?:string;trade:Inspection}){
  const person=trade.participants.find(person=>person.actor===actor);
  if(person&&isPlatform(person.role))return <span className="admin-inspector-actor"><PlatformMark/><span className="caption">Platform</span></span>;
  return person&&["buyer","seller"].includes(person.role)&&/^[0-9a-f]{64}$/.test(person.key)?<span className="admin-inspector-actor"><Persona publicKey={person.key} appearance={person.appearance}/><span className="caption">{roleLabel(person.role)}{person.maker?" · Offer maker":""}</span></span>:
    <span>{person?roleLabel(person.role):actor?short(actor):"Actor not recorded"}</span>;
}
function AdminTradeInspection({id,query,onClose,onReview,disabled}:{id:string;query:(q:AdminQuery)=>Promise<AdminSnapshot>;onClose:()=>void;onReview?:(id:string)=>void;disabled:boolean}){
  const [snapshot,setSnapshot]=useState<AdminSnapshot>(),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const version=useRef(0),heading=useRef<HTMLHeadingElement>(null),root=useRef<HTMLElement>(null);
  function jump(section:string){const target=root.current?.querySelector<HTMLElement>(`[data-inspection-section="${section}"]`);target?.focus({preventScroll:true});target?.scrollIntoView({block:"start",behavior:"instant"});}
  async function load(after=""){
    const current=++version.current;setBusy(true);setError("");
    try{
      const result=await query({view:after?"activity":"trade",trade_id:id,after,filter:""});
      if(current===version.current)setSnapshot(previous=>after&&previous?{...previous,activity:[...previous.activity,...result.activity],next:result.next}:result);
    }catch(error){if(current===version.current)setError(error instanceof Error?error.message:"Trade details could not load.");}
    finally{if(current===version.current)setBusy(false);}
  }
  useEffect(()=>{void load();return()=>{version.current++;};},[id,query]);
  useLayoutEffect(()=>{heading.current?.focus({preventScroll:true});scrollTo(0,0);},[id]);
  const trade=snapshot?.inspection;
  const recorded=trade?.escrows.filter(escrow=>escrow.recorded)??[],pool=recorded.reduce((sum,escrow)=>sum+BigInt(escrow.value_sats),0n);
  const maker=trade?.participants.find(person=>person.maker),taker=trade?.participants.find(person=>person.maker===false);
  const escrowLabel=(role:string,value:string)=>{
    if(role!=="maker_bond"&&role!=="taker_bond")return role.replaceAll("_"," ");
    const isMaker=role==="maker_bond",owner=isMaker?maker:taker,bond=isMaker?trade?.maker_bond_sats:trade?.taker_bond_sats;
    if(owner?.role==="seller"&&bond&&BigInt(value)>BigInt(bond))return "Seller bond and sale Bitcoin";
    return `${roleLabel(owner?.role??(isMaker?"maker":"taker"))} bond`;
  };
  return <section ref={root} className="admin-inspector" aria-label="Trade inspector">
    <div className="admin-inspector-toolbar"><Button variant="quiet" onClick={onClose}>Back to dashboard</Button><Button disabled={busy} onClick={()=>void load()}><RefreshCw aria-hidden="true"/>Refresh trade</Button></div>
    <header className="admin-inspector-heading"><div><h2 ref={heading} data-inspection-section="overview" tabIndex={-1}>Trade {id.slice(-6)}</h2><p className="admin-reference">{id}</p></div>{trade&&<span className="status-label">{stateLabel(trade.state)}</span>}</header>
    {error&&<Notice tone="danger">{error}<Button onClick={()=>void load()}>Try again</Button></Notice>}
    {busy&&<p role="status" className="caption">Loading trade records…</p>}
    {trade&&<>
      <dl className="admin-inspector-summary"><div><dt>Trade amount</dt><dd>{sats(trade.principal_sats)}</dd></div><div><dt>Agreed payment</dt><dd>{fiat(trade.fiat_minor,trade.fiat_currency)} {trade.fiat_currency}</dd></div><div><dt>Recorded escrow</dt><dd>{trade.details_available?sats(pool.toString()):"Not recorded"}</dd></div></dl>
      <div className="help-label"><p className="caption">Saved platform records · revision {trade.revision}</p><HelpTip label="saved platform records">This read-only inspection shows saved records. It does not query current input spendability or establish settlement.</HelpTip></div>
      <nav className="admin-inspector-nav" aria-label="Trade sections">{[["overview","Overview"],["escrows","Escrows"],["transactions","Transactions"],["signatures","Signatures"],["timeline","Timeline"]].map(([section,label])=><Button key={section} variant="quiet" onClick={()=>jump(section)}>{label}</Button>)}</nav>
      {trade.needs_escrow_follow_up&&<Notice tone="caution">This unresolved trade needs follow-up.</Notice>}
      {!trade.details_available&&<Notice>Detailed financial records could not be decoded. The saved record is unchanged.</Notice>}
      <section className="admin-inspector-section"><h3>Participants</h3><div className="admin-inspector-people">{trade.participants.filter(person=>["buyer","seller"].includes(person.role)).map(person=><article key={person.actor}><InspectorActor actor={person.actor} trade={trade}/><Disclosure title="Keys & receiving address"><dl className="admin-inspector-facts"><div><dt>Persona signing key</dt><dd>{person.actor}</dd></div><div><dt>Escrow spending key</dt><dd>{person.key}</dd></div><div><dt>Receiving address</dt><dd>{person.address??"Not recorded"}</dd></div></dl></Disclosure></article>)}</div></section>
      <section className="admin-inspector-section"><h3 tabIndex={-1} data-inspection-section="escrows">Bonds & escrow outputs</h3>
        {onReview&&trade.details_available&&<p className="caption">{roleLabel(maker?.role??"Maker")} agreed bond {recordedSats(trade.maker_bond_sats)} · {roleLabel(taker?.role??"Taker")} agreed bond {recordedSats(trade.taker_bond_sats)}. Recorded outputs are listed below.</p>}
        {trade.escrows.length===0?<p className="admin-empty">No escrow outputs recorded.</p>:trade.escrows.map((escrow,index)=><article className="admin-inspector-record" key={`${escrow.outpoint}:${index}`}><div><strong>{escrowLabel(escrow.role,escrow.value_sats)}</strong><p className="caption">{escrow.recorded?"Funding observation saved":"Proposed funding · not yet observed"}</p></div><strong>{sats(escrow.value_sats)}</strong><div className="admin-inspector-wide"><CopyOutpoint outpoint={escrow.outpoint}/><Disclosure title="Output script"><p className="admin-reference">{escrow.script}</p></Disclosure></div></article>)}
        {onReview&&trade.details_available&&<p className="caption">Trade fees on completion: maker {recordedSats(trade.maker_fee_sats)} · taker {recordedSats(trade.taker_fee_sats)}. Dispute awards follow the signed ruling.</p>}
      </section>
      <section className="admin-inspector-section"><div className="help-label"><h3 tabIndex={-1} data-inspection-section="transactions">Ark transactions</h3><HelpTip label="recorded Ark transactions">Stored transaction references and signature fields. An approval or signature count does not establish provider acceptance or settlement.</HelpTip></div>
        {!trade.transactions.length?<p className="admin-empty">No payout or pending funding transaction recorded.</p>:trade.transactions.map((tx,index)=><article className="admin-inspector-record" key={`${tx.stage}:${index}`}><div><strong>{tx.stage}</strong><p className="caption">{tx.decoded?`${tx.inputs} inputs · ${tx.outputs} outputs · ${tx.signature_fields} signature fields`:"Saved reference"}</p></div><div className="admin-inspector-wide"><p className="admin-reference">{tx.txid||"Transaction could not be decoded"}</p>{!!tx.checkpoints.length&&<Disclosure title={`Checkpoint transaction IDs (${tx.checkpoints.length})`}>{tx.checkpoints.map((id,index)=><p className="admin-reference" key={index}>{id}</p>)}</Disclosure>}</div></article>)}
      </section>
      <section className="admin-inspector-section"><div className="help-label"><h3 tabIndex={-1} data-inspection-section="signatures">Signed approvals</h3><HelpTip label="signed approvals">Checks authenticate exact command bytes. They do not replace funding, quorum or settlement verification. Private messages and evidence payloads are excluded.</HelpTip></div>
        {!trade.signatures.length?<p className="admin-empty">No retained command signatures.</p>:trade.signatures.map(signature=><article className="admin-inspector-record" key={`${signature.command_id}:${signature.digest}:${signature.signature}`}><div><strong>{actions[signature.action]??signature.action}</strong><InspectorActor actor={signature.actor} trade={trade}/></div><span className={signature.verified?"status-label":"admin-log-error"}>{signature.verified?"Signature matches":"Not verified"}</span><div className="admin-inspector-wide"><Disclosure title="Signature & exact references"><dl className="admin-inspector-facts"><div><dt>Command ID</dt><dd>{signature.command_id}</dd></div><div><dt>Prior revision</dt><dd>{signature.revision}</dd></div><div><dt>Command digest</dt><dd>{signature.digest}</dd></div><div><dt>Signature</dt><dd>{signature.signature}</dd></div></dl></Disclosure></div></article>)}
      </section>
      <section className="admin-inspector-section"><div className="help-label"><h3 tabIndex={-1} data-inspection-section="timeline">Trade timeline</h3><HelpTip label="trade timeline">Newest events first. Actor and time remain unknown where they were not recorded.</HelpTip></div>
        {!snapshot.activity.length?<p className="admin-empty">No committed events recorded.</p>:snapshot.activity.map(event=><article className="admin-inspector-record" key={event.seq}><div><strong>{event.action?actions[event.action]??event.action:event.kind==="chat_changed"?"Chat updated":"Trade updated"}</strong><InspectorActor actor={event.actor} trade={trade}/><p className="caption">{event.state?`${stateLabel(event.state)} · `:""}Revision {event.revision}</p></div><div className="admin-event-time">{event.at?<time dateTime={event.at} title={event.at}>{time(event.at)}</time>:"Time not recorded"}</div><div className="admin-inspector-wide"><Disclosure title="Event references"><dl className="admin-inspector-facts"><div><dt>Event</dt><dd>{event.seq}</dd></div><div><dt>Command ID</dt><dd>{event.command_id??"Not recorded"}</dd></div></dl></Disclosure></div></article>)}
        {snapshot.next&&<Button disabled={busy} onClick={()=>void load(snapshot.next)}>Earlier events</Button>}
      </section>
      <Disclosure title="Policy & service references"><dl className="admin-inspector-facts"><div><dt>Policy</dt><dd>{trade.policy_id}</dd></div><div><dt>Funding generation</dt><dd>{trade.generation??"Not recorded"}</dd></div><div><dt>Saved outcome</dt><dd>{trade.outcome??"Not recorded"}</dd></div>{trade.participants.filter(person=>!["buyer","seller"].includes(person.role)).map(person=><div key={person.role}><dt>{roleLabel(person.role)}</dt><dd>{person.key}</dd></div>)}</dl></Disclosure>
      {onReview&&trade.details_available&&["disputed","adjudicating","resolved"].includes(trade.state)&&<Button disabled={disabled} onClick={()=>onReview(id)}>Review dispute submissions<ArrowUpRight aria-hidden="true"/></Button>}
    </>}
  </section>;
}
