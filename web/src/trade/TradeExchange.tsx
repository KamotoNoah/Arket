import {useLayoutEffect, useRef, type ReactNode} from "react";
import {Scale} from "lucide-react";
import type {Trade} from "../protocol";
import {appVisible} from "../installed";

// A report is evidence of a claim. Only completion depicts Bitcoin changing hands.
function sceneFor(state: Trade["state"], disputed: boolean, reported: boolean) {
  if (disputed || state === "disputed" || state === "adjudicating" || state === "resolved") return "dispute";
  switch (state) {
    case "listed": return "review";
    case "matched": return "match";
    case "funded": return "escrow";
    case "payment_sent": return reported ? "report" : "escrow";
    case "releasing": return "release";
    case "completed": return "complete";
    default: return "inactive";
  }
}

// The open counters and Bitcoin sign are cut from one flat disc.
function BitcoinMark() {
  return <svg className="exchange-bitcoin" viewBox="0 0 32 32" fill="currentColor">
    <path fillRule="evenodd" transform="rotate(12 16 16)" d="
      M16 1a15 15 0 1 0 0 30 15 15 0 1 0 0-30Z
      M10 9h3V6.5h1.9V9H17V6.5h1.9v2.7c4 .6 4.9 5.1 1.7 6.5
      3.9 1.5 3 6.7-1.7 7.1v2.7H17V23h-2.1v2.5H13V23h-3v-2.3h1.8v-9.4H10Z
      M15 11.3v3.6h2.1c3.3 0 3.3-3.6 0-3.6Z
      M15 17.1v3.6h2.6c3.5 0 3.5-3.6 0-3.6Z"/>
  </svg>;
}

export function TradeExchange({state, disputed, reported, buyer, visible, children}: {
  state: Trade["state"];
  disputed: boolean;
  reported: boolean;
  buyer: boolean;
  visible: boolean;
  children: ReactNode;
}) {
  const scene = sceneFor(state, disputed, reported);
  const previous = useRef({scene, visible});
  const link = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = {scene, visible};
    if (!link.current || !visible || !before.visible || scene !== "complete" ||
      (before.scene !== "release" && before.scene !== "report") ||
      !appVisible() || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // Move the single mark toward the buyer, then settle it on the receipt.
    const towardBuyer = buyer ? "-50%" : "50%";
    const delivery = link.current.animate([
      {transform:"none", opacity:1},
      {transform:`translateX(${towardBuyer}) scale(.65)`, opacity:0, offset:.58},
      {transform:"scale(.85)", opacity:0, offset:.59},
      {transform:"none", opacity:1},
    ], {duration:480, easing:"ease-in-out"});
    return () => delivery.cancel();
  }, [scene, buyer, visible]);

  return <div className="trade-personas trade-exchange" data-scene={scene}
    role="group" aria-label="You and your trading partner">
    {children}
    {scene !== "inactive" && <div ref={link} className="exchange-link" aria-hidden="true">
      {scene === "dispute" ? <Scale/> : <BitcoinMark/>}
    </div>}
  </div>;
}
