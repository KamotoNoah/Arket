import { useState } from "react";
import { Persona } from "../ui/Persona";
import { Button } from "../ui/controls";
import { ArrowDownLeft, ArrowUpRight, Bitcoin, Check, Circle, Layers, LockKeyhole, LockKeyholeOpen, QrCode, ScanLine, Zap } from "lucide-react";

// One fixed-size sale, at the same rate when posted and accepted.
const sale = 100_000;
const deposit = sale * .05;
const makerFee = sale * .005;
const takerFee = sale * .01;
const sats = (value: number) => value.toLocaleString("en-US");

function Choice({ label, options, second, choose }: {
  label: string;
  options: [string, string];
  second: boolean;
  choose: (second: boolean) => void;
}) {
  return <div className="example-choice" role="group" aria-label={label}>
    {options.map((option, i) => <button key={option} type="button"
      aria-pressed={second === (i === 1)} onClick={() => choose(i === 1)}>{option}</button>)}
  </div>;
}

export function CheckpointExample() {
  const [oneStep, setOneStep] = useState(false);
  const Icon = oneStep ? Check : LockKeyhole;
  return <figure className="trade-example checkpoint-example" aria-label="Checkpoint signature comparison">
    <h2>What the provider receives first</h2>
    <Choice label="Compare release methods" options={["Arket · 2 steps", "1 step"]} second={oneStep} choose={setOneStep} />
    <div aria-live="polite" aria-atomic="true">
      <dl>
        <div><dt>Payout</dt><dd><Check aria-hidden="true" />Both signatures</dd></div>
        <div><dt>Checkpoints</dt><dd><Icon aria-hidden="true" />
          {oneStep ? "Both signatures" : "Unsigned"}
        </dd></div>
      </dl>
      <strong>If the provider won’t sign the payout</strong>
      <p>{oneStep
        ? "It can still sign and publish the checkpoints. If they confirm on Bitcoin, it could claim the sats after a delay."
        : "It can’t move the sats out of escrow with these checkpoints. It still needs both traders’ signatures on them."}</p>
    </div>
  </figure>;
}

export function TradePartners() {
  return <section className="trade-example help-partners" aria-label="Example trade">
    <h2>How much each needs in Arket</h2>
    <div className="help-partners-pair">
      <div>
        <Persona publicKey={samples[0]} name="short" size={72} tint facing="right" mood="curious" />
        <p>Buyer</p>
        <strong>{sats(deposit)} sats</strong>
      </div>
      <div>
        <Persona publicKey={samples[1]} name="short" size={72} tint facing="left" mood="curious" />
        <p>Seller</p>
        <strong>{sats(sale + deposit)} sats</strong>
      </div>
    </div>
  </section>;
}

export function FeeExample() {
  const [buyerPosted, setBuyerPosted] = useState(false);
  const buyerFee = buyerPosted ? makerFee : takerFee;
  const sellerFee = buyerPosted ? takerFee : makerFee;
  return <section className="trade-example" aria-label="Example fees">
    <h2>Trading {sats(sale)} sats</h2>
    <p>Same rate at posting and acceptance.</p>
    <Choice label="Who posted the offer?" options={["Seller posted", "Buyer posted"]} second={buyerPosted} choose={setBuyerPosted} />
    <div aria-live="polite" aria-atomic="true">
      <table>
        <thead><tr><th>In sats</th><th>Buyer</th><th>Seller</th></tr></thead>
        <tbody>
          <tr><th scope="row">Deposit</th><td>{sats(deposit)}</td><td>{sats(deposit)}</td></tr>
          <tr><th scope="row">Fee</th><td>−{sats(buyerFee)}</td><td>−{sats(sellerFee)}</td></tr>
          <tr><th scope="row">Returned</th><td>{sats(deposit - buyerFee)}</td><td>{sats(deposit - sellerFee)}</td></tr>
        </tbody>
      </table>
      <p>The buyer gets <strong>{sats(sale + deposit - buyerFee)} sats</strong> in all, including the {sats(sale)} they bought.</p>
    </div>
  </section>;
}

// Fixed samples use the same portrait renderer as the market, with no wallet data.
const samples = ["help-3", "help-6", "help-4", "help-9", "help-0", "help-2"];

export function PersonaPreview() {
  const [index, setIndex] = useState(0);
  const [mood, setMood] = useState<"attentive" | "curious" | "serene">("attentive");
  return <div className="trade-example help-persona">
    <div aria-live="polite">
      <Persona publicKey={samples[index]} mood={mood} tint />
      <p>Standing · <strong>Established</strong></p>
    </div>
    <Button onClick={() => setIndex((index + 1) % samples.length)}>Change persona</Button>
    <div className="example-choice" role="group" aria-label="Example trade stage">
      {([["attentive", "Your turn"], ["curious", "Waiting"], ["serene", "Closed"]] as const)
        .map(([value, label]) => <button key={value} type="button" aria-pressed={mood === value}
          onClick={() => setMood(value)}>{label}</button>)}
    </div>
  </div>;
}

function Branches({ active }: { active: boolean[] }) {
  return <svg className="signing-wires" aria-hidden="true" viewBox="0 0 300 48" preserveAspectRatio="none">
    <path data-active={active[0]} d="M50 0v14q0 10 10 10h78q12 0 12 12v12" />
    <path data-active={active[2]} d="M250 0v14q0 10-10 10h-78q-12 0-12 12v12" />
    <path data-active={active[1]} d="M150 0v48" />
  </svg>;
}

const methods = [
  {
    label: "Lightning", icon: Zap,
    receive: "Arkade Money delivers the sats to your Ark wallet.",
    send: "Pay an invoice through a swap from Ark.",
  },
  {
    label: "Bitcoin on-chain", icon: Bitcoin,
    receive: "Convert the deposit to Ark after it confirms.",
    send: "Withdraw from Ark to a Bitcoin address.",
  },
  {
    label: "Ark", icon: Layers,
    receive: "Sats arrive directly in your Ark wallet.",
    send: "Send to an Ark address with no transfer fee.",
  },
];

export function WalletRoutes() {
  const [sending, setSending] = useState(false);
  const Icon = sending ? ScanLine : QrCode;
  return <figure className="trade-example wallet-routes" aria-label="Moving Bitcoin into and out of Ark">
    <div className="example-choice" role="group" aria-label="Payment direction">
      <button type="button" aria-pressed={!sending} onClick={() => setSending(false)}>
        <ArrowDownLeft aria-hidden="true" />Receive
      </button>
      <button type="button" aria-pressed={sending} onClick={() => setSending(true)}>
        <ArrowUpRight aria-hidden="true" />Send
      </button>
    </div>
    <div aria-live="polite" aria-atomic="true">
      <div className="wallet-instruction">
        <Icon aria-hidden="true" />
        <div>
          <h2>{sending ? "Scan or paste" : "Share one QR code"}</h2>
          <p>{sending ? "Arket reads the address or invoice and shows the fee before you confirm."
            : "Your Unified QR code can offer all three ways to pay."}</p>
        </div>
      </div>
      <dl>{methods.map(({ label, icon: Method, send, receive }) => <div key={label}>
        <dt><Method aria-hidden="true" />{label}</dt>
        <dd>{sending ? send : receive}</dd>
      </div>)}</dl>
    </div>
  </figure>;
}

// The provider co-signs an Ark transfer separately from the escrow threshold.
export function SignatureExample() {
  const [signed, setSigned] = useState([true, true, false]);
  const count = signed.filter(Boolean).length;
  const Lock = count >= 2 ? LockKeyholeOpen : LockKeyhole;
  const outcome = count < 2 ? "Still locked" : count === 3 ? "Any pair can sign"
    : signed[2] ? signed[1] ? "Release or ruling" : "Dispute settlement" : "Normal release";
  return <section className="signing-example" aria-label="Escrow signature example">
    <h2>Who can release the Bitcoin?</h2>
    <p>Try different signers for a secured trade.</p>
    <div className="signing-keys" role="group" aria-label="Example signers">
      {["Buyer", "Seller", "Arket"].map((label, i) => <button type="button" key={label} aria-pressed={signed[i]}
        onClick={() => setSigned(signed.map((value, j) => j === i ? !value : value))}>
        {signed[i] ? <Check aria-hidden="true" /> : <Circle aria-hidden="true" />}{label}
      </button>)}
    </div>
    <Branches active={signed} />
    <div className="signing-result" aria-live="polite" aria-atomic="true">
      <Lock aria-hidden="true" />
      <strong>{count} of 3 · {outcome}</strong>
      <p>{count < 2 ? "No one can spend the locked Bitcoin alone."
        : count === 3 ? "Any two of these three can authorize a payout."
        : signed[2] && signed[1] ? "The seller and Arket’s arbitrator can settle an eligible ruling or release a renewed escrow under the buyer’s prior approval."
        : signed[2] ? "Arket’s arbitrator and one trader named in the ruling can settle it together."
        : "The buyer signs before paying. The seller adds their signature after receiving the money."}</p>
    </div>
    <p className="provider-note">The Ark provider also signs transfers on Ark.</p>
  </section>;
}
