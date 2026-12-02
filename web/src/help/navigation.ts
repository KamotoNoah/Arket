import type { MouseEvent } from "react";

export function helpRoute() {
  const hash = window.location.hash;
  if (hash === "#help") return "";
  return hash.startsWith("#help/") ? hash.slice("#help/".length) : undefined;
}

export function watchHelp(changed: () => void) {
  window.addEventListener("hashchange", changed);
  const openCenter = () => navigateToHelp("#help");
  if (import.meta.env.MODE === "native") window.addEventListener("arket-help-center", openCenter);
  return () => {
    window.removeEventListener("hashchange", changed);
    window.removeEventListener("arket-help-center", openCenter);
  };
}

// Keep the wallet's existing history state and remember how far back its
// screen is. Ordinary anchors still work when copied or opened in a new tab.
export function followHelpLink(event: MouseEvent<HTMLElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href="#help"], a[href^="#help/"]') : null;
  if (!link) return;
  event.preventDefault();
  navigateToHelp(link.hash);
}

function navigateToHelp(hash: string) {
  if (hash === location.hash) return;
  const depth = helpRoute() === undefined ? 0 : history.state?.helpDepth;
  history.pushState({ ...history.state, helpDepth: typeof depth === "number" ? depth + 1 : undefined }, "", hash);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

export function returnToArket() {
  if (history.state?.helpDepth > 0) {
    history.go(-history.state.helpDepth);
  } else {
    // A guide opened directly has no wallet entry to go back to.
    history.replaceState(history.state, "", location.pathname + location.search);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }
}
