import {useEffect, useRef, useState} from "react";
import {ArrowUpRight, Check, Copy} from "lucide-react";
import {AlertChoices} from "./AlertChoices";
import {Button, Dialog, Field, Notice} from "../ui/controls";
import {nativeTor, wallet} from "./client";
import {openTelegram, type TelegramPreferences, type TelegramRequest, type TelegramStatus} from "./telegram";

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
        {!linked && !pairing && <p>Get alerts in a private Telegram chat.</p>}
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
        {!linked && <p>Arket links your account to this chat. Telegram can see short trade IDs, status changes, message timing and matching public offers. Alerts never include chat text, payment instructions or wallet keys.</p>}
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
