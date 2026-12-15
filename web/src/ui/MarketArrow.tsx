import type { PointerEvent } from "react";

// Touch browsers can defer :active until release, when the page is already
// changing. Start on contact and clear if the gesture turns into a scroll.
function syncTouch(event: PointerEvent<HTMLElement>) {
  if (event.pointerType === "touch" && event.isPrimary)
    event.currentTarget.toggleAttribute("data-arrow-pressed", event.type === "pointerdown");
}

export const marketArrowPress = {
  onPointerDown: syncTouch,
  onPointerUp: syncTouch,
  onPointerCancel: syncTouch,
  onLostPointerCapture: syncTouch,
};

// The same coin anchors both directions. Buy points into it, Sell points out.
export function MarketArrow({ side }: { side: "buy" | "sell" }) {
  return (
    <svg className={`market-arrow market-arrow-${side}`} viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="13" cy="19" r="12.5" fill="currentColor" />
      <path
        d={side === "buy" ? "M26 6 10 22M10 10v10q0 2 2 2h10" : "M10 22 26 6M14 6h10q2 0 2 2v10"}
        fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round"
      />
    </svg>
  );
}
