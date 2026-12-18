import {paymentMethodsForCurrency} from "../trade/payment-order";
import {useId, useState, type SubmitEvent} from "react";
import {ChevronRight, Plus} from "lucide-react";
import {currencies, currencyMinor, minorText, parsePremium, paymentMethodLabel} from "../trade/catalog";
import {Button, Dialog, Field, Notice} from "../ui/controls";
import type {TelegramPreferences, TelegramRule} from "./telegram";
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
    title: [directions[rule.side], rule.currency || "Any currency", rule.method ? paymentMethodLabel(rule.method) : "Any method"].join(" · "),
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

  function apply(event: SubmitEvent<HTMLFormElement>) {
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
            {paymentMethodsForCurrency(currency).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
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

export function AlertChoices({preferences, disabled, onChange}: {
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
