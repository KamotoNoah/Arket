import { createRoot } from "react-dom/client";
import { useState } from "react";
import { Button, Dialog, Field, HelpTip } from "../src/ui/controls";
import "../src/ui/app.css";

// Exercise the shared controls in a real browser, including native top layers.
export function mountHelpControls() {
  const viewport = document.createElement("meta");
  viewport.name = "viewport"; viewport.content = "width=device-width, initial-scale=1";
  document.head.appendChild(viewport);
  function Controls() {
    const [open, setOpen] = useState(true), [draft, setDraft] = useState("");
    return <main>
      <h1>Payment controls</h1>
      <HelpTip label="wallet balance">Available funds exclude saved reservations.</HelpTip>
      <Button onClick={() => setOpen(true)}>Open payment</Button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Payment review">
        <form onSubmit={event => { event.preventDefault(); document.body.dataset.submitted = "yes"; }}>
          <Field label="Amount" help="Review the exact amount and fee before approving."><input value={draft} onChange={event => setDraft(event.target.value)} /></Field>
          <p>1,000 sats + 10 sats fee = 1,010 sats total.</p>
          <Button type="submit">Confirm payment</Button>
        </form>
      </Dialog>
    </main>;
  }
  createRoot(document.body.appendChild(document.createElement("div"))).render(<Controls />);
}
