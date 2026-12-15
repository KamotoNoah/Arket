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
  const pair = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = {scene, visible};
    const row = pair.current;
    if (!row || !visible || !before.visible || scene === before.scene ||
      !appVisible() || matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const funded = before.scene === "match" && scene === "escrow";
    const report = before.scene === "escrow" && scene === "report";
    const delivery = (before.scene === "release" || before.scene === "report") && scene === "complete";
    if (!funded && !report && !delivery) return;

    // The local trader is always on the left. Funding comes from both sides,
    // a report comes from the buyer, and only delivery crosses the gap.
    const link = row.querySelector(".exchange-link");
    const coin = row.querySelector(".exchange-bitcoin");
    if (!link || !coin) return;
    const lines = row.querySelectorAll<HTMLElement>(".exchange-line");
    const portraits = row.querySelectorAll<HTMLElement>(".identity-portrait");
    const recipient = buyer ? 0 : 1;
    const motion: Animation[] = [];
    const deliveryMs = 620;
    const direction = buyer ? -1 : 1;
    const travel = delivery ? direction * (link.clientWidth - coin.clientWidth) / 2 : 0;
    lines.forEach((line, i) => {
      if (report && i !== recipient) return;
      if (delivery) {
        motion.push(line.animate([
          {transform:"scaleX(1)", easing:"ease-in-out"}, {transform:"scaleX(0)", offset:.54},
          {transform:"scaleX(0)", offset:.6, easing:"ease-out"}, {transform:"scaleX(1)"},
        ], deliveryMs));
      } else if (line.firstElementChild) {
        motion.push(line.firstElementChild.animate([
          {transform:"scaleX(0)", opacity:0},
          {transform:"scaleX(1)", opacity:.86, offset:.6},
          {transform:"scaleX(1)", opacity:0},
        ], {duration:420, easing:"ease-in-out"}));
      }
      const portrait = portraits[i];
      if (portrait && (!delivery || i === recipient)) {
        const lean = i === 0 ? 2 : -2;
        motion.push(portrait.animate([
          {transform:"none"},
          {transform:`translate(${lean}px,-1px) rotate(${lean}deg)`, offset:.4},
          {transform:"none"},
        ], {duration:360, delay:delivery ? 205 : 0, easing:"ease-in-out"}));
      }
    });
    if (delivery) {
      motion.push(coin.animate([
        {transform:"none", opacity:1, easing:"ease-in"},
        {transform:`translate(${travel / 2}px,-3px) rotate(${direction * 12}deg)`, opacity:1, offset:.27, easing:"ease-out"},
        {transform:`translateX(${travel}px) scale(.68) rotate(${direction * 24}deg)`, opacity:0, offset:.54},
        {transform:"scale(.78)", opacity:0, offset:.6, easing:"ease-out"},
        {transform:"none", opacity:1},
      ], {duration:deliveryMs}));
    } else if (funded) {
      motion.push(coin.animate([{transform:"none"}, {transform:"translateY(-2px) scale(1.06)"}, {transform:"none"}],
        {duration:300, delay:150, easing:"ease-in-out"}));
    }
    return () => motion.forEach(animation => animation.cancel());
  }, [scene, buyer, visible]);

  return <div ref={pair} className="trade-personas trade-exchange" data-scene={scene}
    role="group" aria-label="You and your trading partner">
    {children}
    {scene !== "inactive" && <div className="exchange-link" aria-hidden="true">
      {scene === "dispute" ? <Scale/> : <>
        <span className="exchange-line"><span/></span>
        <BitcoinMark/>
        <span className="exchange-line"><span/></span>
      </>}
    </div>}
  </div>;
}
