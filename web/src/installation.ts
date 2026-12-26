import { useSyncExternalStore } from "react";

type Prompt = Event & { prompt(): Promise<{outcome: "accepted" | "dismissed"}> };
type InstallState = "hidden" | "manual" | "failed" | "installed" | Prompt;
let state: InstallState = "hidden";
const listeners = new Set<() => void>();

function update(next: InstallState) {
  state = next;
  for (const listener of listeners) listener();
}

// The browser can offer installation before the wallet or Help has loaded.
// Keep the one-use event in this tab only, and wait for a deliberate click.
export function watchInstallation() {
  if (!window.isSecureContext || window.top !== window.self ||
      matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & {standalone?: boolean}).standalone) return;
  update("manual");
  window.addEventListener("beforeinstallprompt", event => {
    if (state === "installed" || !("prompt" in event) || typeof event.prompt !== "function") return;
    event.preventDefault();
    update(event as Prompt);
  });
  window.addEventListener("appinstalled", () => update("installed"));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const snapshot = () => state;
export const useInstallation = () => useSyncExternalStore(subscribe, snapshot, snapshot);

export async function install() {
  if (typeof state === "string") return;
  const offer = state;
  update("manual");
  try {
    const result = await offer.prompt();
    if (result?.outcome === "accepted") update("installed");
  } catch {
    // A stale offer can expire. Never retry it or expose the browser error.
    if (snapshot() === "manual") update("failed");
  }
}
