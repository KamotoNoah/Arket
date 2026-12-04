import { useEffect, useState } from "react";
import type { TorRoute } from "../wallet/types";
import { resetTorConnection } from "../ConnectionChoice";
import { Button, Notice } from "./controls";

const shell = (globalThis as { __TAURI__?: { core: { invoke<T>(command: string): Promise<T> } } }).__TAURI__?.core;
type Report = [percent: number, stage: string, functional: boolean];
const waitingLines = [
  "Taking the scenic route",
  "Peeling another onion layer",
  "Lacing up the fox’s boots",
  "Knocking on the back door",
];

export function useTorBootstrap(route: TorRoute | undefined) {
  const [report, setReport] = useState<Report>();
  const [routeAnswered, setRouteAnswered] = useState(false);
  const answered = route === "ready" || route === "reconnecting";
  useEffect(() => {
    if (answered) setRouteAnswered(true);
  }, [answered]);
  const ready = !!report?.[2] || answered || routeAnswered;
  const watching = route !== undefined && !ready;
  useEffect(() => {
    if (!watching) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const value = await shell?.invoke<Report>("tor_progress");
        if (current && value) {
          setReport(value);
          if (value[2]) return;
        }
      } catch {
        // The native wallet may still be opening.
      }
      if (current) timer = setTimeout(read, 400);
    };
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [watching]);
  return { ready, report };
}

export function TorSplash({ route, report, online }: { route: TorRoute; report?: Report; online: boolean }) {
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState("");
  const percent = report?.[1] ? report[0] : undefined;
  const title = !online ? "You're offline. Arket connects when the network returns."
    : route === "retrying" ? "Tor is not ready yet."
    : percent ? "Connecting to Tor" : "Starting Tor";
  const waiting = online && route !== "retrying";
  return <div className="tor-splash">
    <img src="/assets/brand/wordmark.svg" width="120" alt="" />
    <h1 aria-live="polite"><span key={title} className="progress-status-text">{title}</span></h1>
    <div className="tor-splash-meter">
      {waiting && <div className="tor-splash-lines" aria-hidden="true">
        {waitingLines.map(line => <span key={line}>{line}</span>)}
      </div>}
      <div className="tor-splash-track" role="progressbar" aria-label="Tor bootstrap" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} data-waiting={waiting}>
        <span style={percent === undefined ? undefined : { width: `${percent}%` }} />
      </div>
      <p className="tor-splash-percent">{percent === undefined ? "—" : `${percent}%`}</p>
    </div>
    {route === "retrying" && online && <Notice tone="caution">Arket stays in Tor mode.</Notice>}
    {error && <Notice tone="caution">{error}</Notice>}
    {route === "retrying" && online && <Button variant="secondary" disabled={resetting} onClick={() => {
      setResetting(true); setError("");
      void resetTorConnection().catch(reason => {
        setError(reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "Could not reset Tor.");
        setResetting(false);
      });
    }}>{resetting ? "Resetting Tor…" : "Retry Tor connection"}</Button>}
    <details className="tor-splash-details">
      <summary>Connection details</summary>
      <dl className="tor-connection-debug">
        <dt>Proxy</dt><dd>Arti</dd>
        <dt>Tor bootstrap</dt><dd>{percent === undefined ? "Starting" : `${percent}%`}</dd>
        <dt>Arti stage</dt><dd>{report?.[1] || "Waiting for Arti"}</dd>
        <dt>Wallet route</dt><dd><code>{route}</code></dd>
        <dt>Device network</dt><dd>{online ? "Online" : "Offline"}</dd>
        <dt>Direct fallback</dt><dd>Off</dd>
      </dl>
    </details>
  </div>;
}
