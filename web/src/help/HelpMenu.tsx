import { useId, useLayoutEffect, useRef, useState } from "react";
import { BookOpen, CircleHelp } from "lucide-react";
import { Button, positionPopover } from "../ui/controls";
import { useInstallation } from "../installation";

export function HelpMenu({ above = false }: { above?: boolean }) {
  const install = useInstallation();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      if (!trigger.current?.getClientRects().length) panel.current?.hidePopover();
      else positionPopover(trigger.current, panel.current, above);
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open, above]);

  return <>
    <Button ref={trigger} variant="quiet" className="help-menu-trigger" data-help-trigger=""
      popoverTarget={id} aria-expanded={open} aria-controls={id} aria-label="Help" title="Help">
      <CircleHelp aria-hidden="true" /><span>Help</span>
    </Button>
    <nav ref={panel} id={id} popover="auto" className="help-menu" aria-label="Help"
      onToggle={event => setOpen(event.newState === "open")}
      onClick={event => {
        if (event.target instanceof Element && event.target.closest("a")) panel.current?.hidePopover();
      }}>
      <a href="#help"><BookOpen aria-hidden="true" />Help Center</a>
      <a href="#help/start/first-trade">Your first trade</a>
      <a href="#help/wallet/balance#did-my-wallet-payment-go-through">Wallet payment pending?</a>
      <a href="#help/problems/trade-payment#i-paid-wheres-my-bitcoin">I paid the seller</a>
      {install !== "hidden" && install !== "installed" && <a href="#help/start/install">Install Arket</a>}
    </nav>
  </>;
}
