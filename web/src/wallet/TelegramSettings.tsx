import {useEffect, useId, useRef, useState, type FormEvent} from "react";
import {ArrowUpRight, Check, ChevronRight, Copy, Plus} from "lucide-react";
import {currencies, currencyMinor, minorText, parsePremium, paymentMethod, paymentMethods} from "../trade/catalog";
import {Button, Dialog, Field, Notice} from "../ui/controls";
import {nativeTor, wallet} from "./client";
import {openTelegram, type TelegramPreferences, type TelegramRequest, type TelegramRule, type TelegramStatus} from "./telegram";
import "./telegram-settings.css";

const maxRules = 8;
const directions = {either:"Buy or sell", buy:"Buy", sell:"Sell"};
const formatPremium = (bps: number) => (bps > 0 ? "+" : "") + bps / 100 + "%";

function describeRule(rule: TelegramRule) {
  const amount = (minor: string) => minorText(minor, rule.currency) + " " + rule.currency;
  const {minMinor, maxMinor, minBps, maxBps} = rule;
  const limits = [
    minMinor && maxMinor ? minorText(minMinor, rule.currency) + " – " + amount(maxMinor)
      : minMinor ? "From " + amount(minMinor) : maxMinor ? "Up to " + amount(maxMinor) : "",
    minBps !== undefined && maxBps !== undefined ? formatPremium(minBps) + " to " + formatPremium(maxBps) + " premium"
      : minBps !== undefined ? "Min premium " + formatPremium(minBps) : maxBps !== undefined ? "Max premium " + formatPremium(maxBps) : "",
  ].filter(Boolean);
  return {
    title: [directions[rule.side], rule.currency || "Any currency", paymentMethod(rule.method)?.name ?? "Any method"].join(" · "),
    limits: limits.join(" · ") || (rule.side === "either" && !rule.currency && !rule.method ? "Every new offer" : "Any amount and premium"),
  };
}

function OfferFilter({rule, onApply, onRemove, onClose}: {
  rule?: TelegramRule; onApply: (rule: TelegramRule) => void; onRemove: () => void; onClose: () => void;
}) {
  const id = useId();
  const [side, setSide] = useState<TelegramRule["side"]>(rule?.side ?? "either");
  const [currency, setCurrency] = useState(rule?.currency ?? "");
  const [method, setMethod] = useState(rule?.method ?? "");
  const [low, setLow] = useState(rule?.minMinor ? minorText(rule.minMinor, currency) : "");
  const [high, setHigh] = useState(rule?.maxMinor ? minorText(rule.maxMinor, currency) : "");
  const [min, setMin] = useState(rule?.minBps !== undefined ? String(rule.minBps / 100) : "");
  const [max, setMax] = useState(rule?.maxBps !== undefined ? String(rule.maxBps / 100) : "");
  const [error, setError] = useState("");
  const all = side === "either" && !currency && !method && !min.trim() && !max.trim();

  function apply(event: FormEvent) {
    event.preventDefault();
    try {
      const minMinor = low.trim() ? currencyMinor(low.trim(), currency) : undefined;
      const maxMinor = high.trim() ? currencyMinor(high.trim(), currency) : undefined;
      const minBps = min.trim() ? parsePremium(min.trim()) : undefined;
      const maxBps = max.trim() ? parsePremium(max.trim()) : undefined;
      if (minMinor && maxMinor && BigInt(minMinor) > BigInt(maxMinor))
        throw new Error("Minimum amount must be at or below the maximum.");
      if (minBps !== undefined && maxBps !== undefined && minBps > maxBps)
        throw new Error("Minimum premium must be at or below the maximum.");
      onApply({side, currency, method, minMinor, maxMinor, minBps, maxBps});
    } catch (e) {
      setError(e instanceof Error ? e.message : "Check the amounts and premiums.");
    }
  }

  return <Dialog open onClose={onClose} title={rule ? "Edit offer filter" : "New offer filter"}
    focusSelector="button[aria-pressed=true]"
    footer={<>
      {all && <p role="status">This filter matches every new offer.</p>}
      {error && <Notice tone="caution" role="alert">{error}</Notice>}
      <div className="telegram-actions">
        {rule && <Button className="telegram-remove" variant="quiet" onClick={onRemove}>Remove filter</Button>}
        <Button variant="primary" type="submit" form={id}>{rule ? "Update filter" : "Add filter"}</Button>
      </div>
    </>}>
    <form id={id} className="telegram-filter" onSubmit={apply} onChange={() => setError("")}>
      <div className="market-directions" role="group" aria-label="I want to">
        <span aria-hidden="true">I want to</span>
        {(Object.keys(directions) as TelegramRule["side"][]).map(key =>
          <Button key={key} variant="quiet" aria-pressed={side===key} onClick={() => setSide(key)}>{directions[key]}</Button>)}
      </div>
      <div className="telegram-pair">
        <Field label="Currency">
          <select value={currency} onChange={e => {setCurrency(e.target.value); setLow(""); setHigh("");}}>
            <option value="">Any</option>
            {currencies.map(c => <option key={c.code}>{c.code}</option>)}
          </select>
        </Field>
        <Field label="Payment method">
          <select value={method} onChange={e => setMethod(e.target.value)}>
            <option value="">Any</option>
            {paymentMethods.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </Field>
      </div>
      <div className="telegram-pair">
        <Field label="Minimum amount">
          <input disabled={!currency} placeholder="Any" inputMode="decimal" value={low} onChange={e => setLow(e.target.value)}/>
        </Field>
        <Field label="Maximum amount">
          <input disabled={!currency} placeholder="Any" inputMode="decimal" value={high} onChange={e => setHigh(e.target.value)}/>
        </Field>
        <p>{currency ? "You’ll get offers with at least one amount in this " + currency + " range." : "Choose a currency to set an amount range."}</p>
      </div>
      <div className="telegram-pair">
        <Field label="Min premium (%)">
          <input placeholder="Any" value={min} onChange={e => setMin(e.target.value)}/>
        </Field>
        <Field label="Max premium (%)">
          <input placeholder="Any" value={max} onChange={e => setMax(e.target.value)}/>
        </Field>
        <p>Use a negative premium for prices below market.</p>
      </div>
    </form>
  </Dialog>;
}

function AlertChoices({preferences, disabled, onChange}: {
  preferences: TelegramPreferences; disabled: boolean; onChange: (value: TelegramPreferences) => void;
}) {
  const [editing, setEditing] = useState<number>();
  const {rules, offers} = preferences;

  function toggle(field: "trades" | "offers", title: string, detail: string) {
    return <label className="telegram-toggle">
      <span><strong>{title}</strong><span>{detail}</span></span>
      <input type="checkbox" role="switch" aria-label={title} disabled={disabled} checked={preferences[field]}
        onChange={e => onChange({...preferences, [field]:e.target.checked})}/>
    </label>;
  }
  function update(index: number, rule?: TelegramRule) {
    const next = rules.slice();
    if (rule) next[index] = rule;
    else next.splice(index, 1);
    onChange({...preferences, rules:next});
    setEditing(undefined);
  }

  return <section aria-label="What to send">
    {toggle("trades", "Trade updates", "When the status of one of your trades changes.")}
    {toggle("offers", "New offers", offers ? "One alert per offer that matches any of your filters." : "When someone lists an offer that fits your filters.")}
    {offers && <>
      {rules.map((rule, i) => {
        const {title, limits} = describeRule(rule);
        return <button type="button" className="telegram-rule" key={i} disabled={disabled} onClick={() => setEditing(i)}>
          <span><strong>{title}</strong><span>{limits}</span></span>
          <ChevronRight aria-hidden="true"/>
        </button>;
      })}
      {rules.length < maxRules
        ? <Button disabled={disabled} onClick={() => setEditing(rules.length)}><Plus aria-hidden="true"/>Add offer filter</Button>
        : <p>All eight filters are in use. Edit a filter to change or remove it.</p>}
      {editing !== undefined && <OfferFilter rule={rules[editing]} onApply={rule => update(editing, rule)}
        onRemove={() => update(editing)} onClose={() => setEditing(undefined)}/>}
    </>}
  </section>;
}

function StartBot({bot, link}: {bot: string; link: string}) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const match = /^https:\/\/t\.me\/([A-Za-z][A-Za-z0-9_]{4,31})\?start=([A-Za-z0-9_-]{43})$/.exec(link);
  if (!match || match[1] !== bot) return <Notice tone="caution">Cancel this connection and create a new link.</Notice>;
  const command = "/start " + match[2];
  return <>
    <p>Open <strong>@{bot}</strong> in Telegram and tap Start. Come back here with the six-digit code.</p>
    {nativeTor && <p>This link opens outside Arket. Telegram uses its own connection settings.</p>}
    <div className="action-row">
      {import.meta.env?.MODE==="native"
        ? <Button onClick={() => void openTelegram(link).catch(() => setManual(true))}>Open Telegram <ArrowUpRight aria-hidden="true"/></Button>
        : <a className="button" href={link} target="_blank" rel="noopener noreferrer">Open Telegram <ArrowUpRight aria-hidden="true"/></a>}
      <Button variant="quiet" onClick={async () => {
        try {await navigator.clipboard.writeText(command); setCopied(true);}
        catch {setManual(true);}
      }}>{copied ? <Check aria-hidden="true"/> : <Copy aria-hidden="true"/>}Copy start command</Button>
    </div>
    {(copied || manual) && <div role="status">
      <p>{copied ? "Command copied. Paste it" : "Send this command"} only in your private chat with @{bot}.</p>
      {manual && <code>{command}</code>}
    </div>}
  </>;
}

export default function TelegramSettings() {
  const [status, setStatus] = useState<TelegramStatus>();
  const [draft, setDraft] = useState<TelegramPreferences>();
  const [code, setCode] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<TelegramRequest["action"]>();
  const [expiredAt, setExpiredAt] = useState<number>();
  const busy = useRef(false);
  const panel = useRef<HTMLDivElement>(null);

  const expiresAt = status?.expiresAt;
  const expired = expiresAt !== undefined && expiredAt === expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setTimeout(() => {
      setExpiredAt(expiresAt);
      setCode("");
    }, Math.max(0, (expiresAt + 1) * 1000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  useEffect(() => {
    if (status?.link) panel.current?.querySelector<HTMLElement>(".telegram-pairing .button")?.focus();
  }, [status?.link]);

  async function request(input: TelegramRequest) {
    if (busy.current) return;
    busy.current = true;
    setPending(input.action);
    setError("");
    setMessage("");
    try {
      const result = await wallet.telegram(input);
      setStatus(result);
      if (input.action !== "test") setCode("");
      if (input.action !== "test") setDraft(undefined);
      if (input.action === "save") setMessage(input.code ? "Telegram connected. Alerts are on." : "Alert settings saved.");
      if (input.action === "test") setMessage("Test alert queued. Check your Telegram chat.");
      if (input.action === "disconnect") setMessage(status?.linked ? "Telegram disconnected." : "Connection cancelled.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t check your Telegram alerts. Try again.");
    } finally {
      busy.current = false;
      setPending(undefined);
    }
  }
  useEffect(() => {void request({action:"status"});}, []);

  const retry = <Button variant="quiet" disabled={!!pending} onClick={() => void request({action:"status"})}>Reload settings</Button>;
  if (!status) return error ? <Notice tone="caution" role="alert">{error} {retry}</Notice> : <p role="status">Loading Telegram alerts…</p>;

  const {linked, available, bot, link} = status;
  // Expired links are absent from the platform's current settings.
  const version = expired ? "" : status.version;
  const preferences = draft ?? status.preferences;
  const pairing = !linked && !!expiresAt;
  const missingRule = preferences.offers && !preferences.rules.length;
  const needsChoice = !linked && !preferences.offers && !preferences.trades;
  // Opening Telegram can evict the wallet on mobile. Keep the offer choices
  // with the pending link so they return with the confirmation prompt.
  const createLink = () => void request({action:"link", version, preferences});
  const save = () => void request({action:"save", version, preferences, ...(pairing ? {code} : {})});
  const invalid = !!pending || needsChoice || missingRule;
  const newLink = <Button disabled={invalid} onClick={createLink}>{pending==="link" ? "Creating link…" : "Create new link"}</Button>;

  return <div className="telegram-settings" ref={panel}>
    {linked && <div className="telegram-connected">
      <strong><Check aria-hidden="true"/>{bot ? "Connected to @" + bot : "Telegram connected"}</strong>
      {available && <Button disabled={!!pending} onClick={() => void request({action:"test", version})}>
        {pending==="test" ? "Sending test…" : "Send test"}
      </Button>}
    </div>}
    {!available ? <Notice tone="caution">Telegram alerts are unavailable on this platform. {retry}</Notice> :
      <>
        {!linked && !pairing && <p>Get updates in a private Telegram chat, even when Arket is closed.</p>}
        {pairing && (expired
          ? <Notice tone="caution">Your connection link has expired. {newLink}</Notice>
          : <div className="telegram-pairing">
              {link && bot ? <StartBot bot={bot} link={link}/> : <>
                <p>Enter the code from your private chat with @{bot}. If you haven’t started the bot, create a new link.</p>
                {newLink}
              </>}
              <Field label="Confirmation code" hint={"Expires at " + new Date(expiresAt! * 1000).toLocaleTimeString([], {hour:"numeric", minute:"2-digit"})}>
                <input type="text" autoComplete="one-time-code" inputMode="numeric" placeholder="6 digits" value={code} disabled={!!pending}
                  onChange={e => {setCode(e.target.value.replace(/\D/g, "").slice(0,6)); setError("");}}/>
              </Field>
            </div>)}
        <AlertChoices preferences={preferences} disabled={!!pending} onChange={value => {
          setDraft(value); setMessage(""); setError("");
        }}/>
        {missingRule && <p role="status">Add a filter to start receiving offer alerts.</p>}
        {needsChoice && <p role="status">Choose at least one type of alert to connect.</p>}
        {linked && !preferences.trades && !preferences.offers && <p role="status">{draft ? "Save to pause all alerts." : "All alerts are paused."}</p>}
        {!linked && <p>Arket links your account to this chat. Telegram can see short trade IDs, status changes and matching public offers. Alerts never include chat text, payment instructions or wallet keys.</p>}
        {(!linked || draft) && !expired && <div className="telegram-actions">
          {linked && <Button variant="quiet" disabled={!!pending} onClick={() => {setDraft(undefined); setError("");}}>Discard changes</Button>}
          <Button variant="primary" disabled={invalid || pairing && code.length !== 6} onClick={linked || pairing ? save : createLink}>
            {pending === "link" ? "Creating link…" : pending === "save" ? "Saving changes…" : linked ? "Save changes" : pairing ? "Enable alerts" : "Connect Telegram"}
          </Button>
        </div>}
      </>}
    {message && <Notice tone="positive">{message}</Notice>}
    {error && <Notice tone="caution" role="alert">{error} {retry}</Notice>}
    {pairing && <Button variant="quiet" disabled={!!pending} onClick={() => void request({action:"disconnect", version})}>Cancel connection</Button>}
    {linked && <div className="telegram-end">
      <Button variant="quiet" className="telegram-remove" disabled={!!pending} onClick={() => setConfirm(true)}>
        {pending === "disconnect" ? "Disconnecting…" : "Disconnect Telegram"}
      </Button>
      <Dialog open={confirm} onClose={() => setConfirm(false)} title="Disconnect Telegram?"
        description="Arket will stop sending alerts and remove your saved filters. Messages already sent will stay in your chat.">
        <div className="telegram-actions">
          <Button variant="quiet" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="danger" onClick={() => {setConfirm(false); void request({action:"disconnect", version});}}>Disconnect</Button>
        </div>
      </Dialog>
    </div>}
  </div>;
}
