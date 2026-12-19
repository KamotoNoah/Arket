import { useLayoutEffect, useRef, type MouseEvent } from "react";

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

export function navigateToHelp(hash: string) {
  if (hash === location.hash) return;
  const depth = helpRoute() === undefined ? 0 : history.state?.helpDepth;
  history.pushState({ ...history.state, helpDepth: typeof depth === "number" ? depth + 1 : undefined }, "", hash);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

export function returnToArket() {
  // A long Help session can evict the wallet entry. history.length also
  // counts forward entries, so use the current index when it's available.
  const { navigation } = window as Window & { navigation?: { currentEntry: NavigationHistoryEntry | null } };
  const depth = history.state?.helpDepth;
  const available = navigation?.currentEntry?.index ?? history.length - 1;
  if (depth > 0 && depth <= available) {
    history.go(-depth);
  } else {
    // Direct links and expired entries both need to close Help in place.
    history.replaceState({ ...history.state, helpDepth: undefined }, "", location.pathname + location.search);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }
}

export function useHelpDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const surface = dialog.current!;
    const priorTitle = document.title;
    surface.showModal();
    return () => {
      surface.close();
      document.title = priorTitle;
      const trigger = Array.from(document.querySelectorAll<HTMLElement>("[data-help-trigger]"))
        .find(button => button.getClientRects().length);
      (trigger ?? document.getElementById("main-content"))?.focus({ preventScroll: true });
    };
  }, []);
  return dialog;
}
