import { useState } from "react";
import { resetTorConnection } from "../ConnectionChoice";
import {androidShell} from "../installed";
import type { TorRoute } from "../wallet/types";
import { wallet } from "../wallet/client";
import { Button, Dialog, Notice } from "./controls";

const labels: Record<TorRoute, string> = {
  idle: "Waiting for Arket’s relay",
  connecting: "Opening Arket’s relay",
  retrying: "Arket’s relay hasn’t answered",
  reconnecting: "Reconnecting to Arket’s relay",
  ready: "Arket relay connected through Tor",
};

export function TorConnection({ route, online }: {
  route: TorRoute;
  online: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState("");

  function reset() {
    setResetting(true);
    setError("");
    void resetTorConnection().catch(reason => {
      setResetting(false);
      setError(reason instanceof Error?reason.message:typeof reason==="string"?reason:"Could not reset Tor.");
    });
  }

  return <>
    <Button className="icon-button tor-connection-indicator" variant="quiet" data-route={route}
      aria-label={`Tor connection: ${labels[route]}`} title={labels[route]} onClick={() => { setError(""); setOpen(true); }}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 2v4m0 0c1 4 7 5 7 10a7 7 0 0 1-14 0c0-5 6-6 7-10Z" />
        <path d="M12 6c0 4-3.5 6-3.5 10.2 0 3 1.5 5.3 3.5 6.8m0-17c0 4 3.5 6 3.5 10.2 0 3-1.5 5.3-3.5 6.8m0-12v9" />
      </svg>
      <span>Tor</span>
    </Button>
    <Dialog title="Tor connection" open={open} onClose={() => { if (!resetting) setOpen(false); }}>
      <p role="status"><strong>{labels[route]}</strong></p>
      <p>Tor hides your IP address from the services Arket uses. Arket does not fall back to Direct.</p>
      <details>
        <summary>Connection debug</summary>
        <dl className="tor-connection-debug">
          <dt>Proxy</dt><dd>Arti</dd>
          <dt>Relay state</dt><dd><code>{route}</code></dd>
          <dt>Device network</dt><dd>{online ? "Online" : "Offline"}</dd>
          <dt>Direct fallback</dt><dd>Off</dd>
        </dl>
      </details>
      <p className="muted">Reset closes the current Tor circuits and locks the wallet. {androidShell ? "Reopen Arket to build new circuits." : "Arket restarts to build new circuits."} Saved operations are kept.</p>
      {error && <Notice tone="caution">{error}</Notice>}
      {online && route !== "ready" && <Button variant="secondary" disabled={resetting} onClick={wallet.retryTorRelay}>Retry Arket connection</Button>}
      <Button variant="secondary" disabled={resetting} onClick={reset}>{resetting ? "Resetting Tor…" : "Reset Tor connection"}</Button>
    </Dialog>
  </>;
}
