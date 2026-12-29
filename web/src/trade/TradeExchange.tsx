import {useLayoutEffect, useRef, useState, type ReactNode} from "react";
import {Scale} from "lucide-react";
import {sats, type Trade} from "../protocol";
import {appVisible} from "../installed";
import {Dialog, Disclosure, Notice} from "../ui/controls";
import {CopyOutpoint} from "../ui/CopyOutpoint";
import {hasBothEscrowLocks, sameReviewTerms} from "./lifecycle";
import type {TradeDetails} from "./model";
import {contributionOwner} from "./terms";

// A payment report is a claim. Only a completed trade moves the coin to the buyer.
function sceneFor(state: Trade["state"], disputed: boolean, reported: boolean, secured: boolean) {
  if (disputed || state === "disputed" || state === "adjudicating" || state === "resolved") return "dispute";
  switch (state) {
    case "listed": return "review";
    case "matched": return secured ? "escrow" : "match";
    case "funded": return "escrow";
    case "payment_sent": return reported ? "report" : "escrow";
    case "releasing": return "release";
    case "completed": return "complete";
    default: return "inactive";
  }
}

type Scene = ReturnType<typeof sceneFor>;

function ExchangeMark({scene,buyer}:{scene:Scene;buyer:boolean}) {
  if(scene==="dispute")return <Scale/>;
  const lock=scene==="match"||scene==="escrow"||scene==="report"&&!buyer;
  return <svg className="exchange-mark" viewBox="0 0 48 48" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    {lock&&<>
      <path className="exchange-shackle" d="M16 12V9a8 8 0 0 1 16 0v3"/>
      <rect x="9" y="12" width="30" height="25" rx="6"/>
    </>}
    {scene==="report"&&buyer&&<>
      <rect x="5" y="10" width="38" height="27" rx="5"/>
      <path className="exchange-stroke" pathLength="1" d="m6 13 18 13 18-13"/>
    </>}
    {scene==="release"&&<g className="exchange-sheet">
      <path d="M29 3H13a4 4 0 0 0-4 4v34a4 4 0 0 0 4 4h22a4 4 0 0 0 4-4V13L29 3ZM29 4v6a3 3 0 0 0 3 3h6"/>
      <path className="exchange-stroke" pathLength="1" d="M15 38q9-8 6-2t5 0q-2 3 7 0"/>
    </g>}
    <g transform="translate(14 14) scale(.625)" stroke="none">
      <circle cx="16" cy="16" r="17" fill="var(--background)"/>
      <g className="exchange-bitcoin">
        <path fillRule="evenodd" fill="#f3c180" transform="rotate(12 16 16)" d="
          M16 1a15 15 0 1 0 0 30 15 15 0 1 0 0-30Z
          M10 9h3V6.5h1.9V9H17V6.5h1.9v2.7c4 .6 4.9 5.1 1.7 6.5
          3.9 1.5 3 6.7-1.7 7.1v2.7H17V23h-2.1v2.5H13V23h-3v-2.3h1.8v-9.4H10Z
          M15 11.3v3.6h2.1c3.3 0 3.3-3.6 0-3.6Z
          M15 17.1v3.6h2.6c3.5 0 3.5-3.6 0-3.6Z"/>
      </g>
    </g>
  </svg>;
}

type EscrowView = {
  trade: Trade;
  terms: TradeDetails;
  check?: {trade:Trade;at:number;expiresAt?:number};
  conflict?: string;
};

function escrowTime(ms:number) {
  const date=new Date(ms);
  return Number.isFinite(date.getTime())
    ?<time dateTime={date.toISOString()}>{date.toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"})}</time>
    :"Unavailable";
}

function EscrowButton({trade,terms,check,conflict,children}:EscrowView & {children:ReactNode}) {
  const [open,setOpen]=useState(false);
  const paired=terms.makerBondPaired&&hasBothEscrowLocks(terms);
  const checked=open&&!conflict&&paired&&trade.state!=="matched"&&check&&sameReviewTerms(check.trade,trade)
    ?check:undefined;
  const deposit=(role:"buyer"|"seller")=>sats(trade.maker_role===role?trade.maker_bond_sats:trade.taker_bond_sats);
  return <>
    <button type="button" className="exchange-escrow" aria-haspopup="dialog" aria-label="View escrow details"
      title="View escrow details" onClick={()=>setOpen(true)}>{children}</button>
    {open&&<Dialog open title="Trade escrow" onClose={()=>setOpen(false)}>
      {conflict?<Notice tone="danger" role="alert">{conflict}</Notice>
        :trade.state==="matched"?<p>The payment window hasn’t opened yet.</p>
        :checked?<p>Your wallet checked both Ark outputs on {escrowTime(checked.at)}.</p>
        :<p>Showing the agreed amounts. No wallet check is available for this escrow.</p>}
      <dl className="value-list">
        <div><dt>Bitcoin for sale</dt><dd>{sats(trade.principal_sats)} sats</dd></div>
        <div><dt>Buyer deposit</dt><dd>{deposit("buyer")} sats</dd></div>
        <div><dt>Seller deposit</dt><dd>{deposit("seller")} sats</dd></div>
      </dl>
      <p className="caption">{paired?"Spending from escrow takes two of three signatures from the buyer, seller and arbitrator. The Ark provider also signs online.":"The maker’s deposit is separate until both traders’ funds are in escrow."}</p>
      {checked&&<Disclosure title="Ark outputs">
        <dl className="value-list">{terms.locks.map(lock=>{
          const owner=contributionOwner(lock.role,trade.maker_role)==="seller"?"Seller":"Buyer";
          return <div key={lock.role}><dt>{owner} · {sats(String(lock.value))} sats</dt>
            <dd><CopyOutpoint compact label={owner} outpoint={`${lock.txid}:${lock.vout}`}/></dd></div>;
        })}
          {!!checked.expiresAt&&<div><dt>Earliest output expiry</dt><dd>{escrowTime(checked.expiresAt*1000)}</dd></div>}
          {terms.readinessProof&&[terms.readinessProof,...(terms.renewalHistory??[]).map(r=>r.proof)].map(proof=>
            <div key={proof.commitmentTxid}><dt>Escrow renewed</dt><dd>{escrowTime(proof.refreshedAt*1000)}</dd></div>)}
        </dl>
      </Disclosure>}
    </Dialog>}
  </>;
}

export function TradeExchange({secured, buyer, visible, children, ...escrow}: EscrowView & {
  secured: boolean;
  buyer: boolean;
  visible: boolean;
  children: ReactNode;
}) {
  const scene = sceneFor(escrow.trade.state, !!escrow.terms.dispute, !!escrow.terms.paymentReport, secured);
  const inspect=visible&&(scene==="match"||scene==="escrow"||scene==="report");
  const mark=<ExchangeMark scene={scene} buyer={buyer}/>;
  const previous = useRef({scene, visible});
  const pair = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = {scene, visible};
    const row = pair.current;
    // A saved receipt always shows the final position without replaying delivery.
    if (!row || !visible || !before.visible || scene!=="complete" ||
      (before.scene!=="release" && before.scene!=="report") ||
      !appVisible() || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const mark=row.querySelector(".exchange-mark");
    if(!mark)return;
    const delivery=mark.animate([
      {transform:"translate(0,0)"},
      {transform:buyer?"translate(-9cqi,-5px) rotate(14deg)":"translate(9cqi,-5px) rotate(-14deg)",offset:.47},
      {transform:"var(--buyer-landing)"},
    ],{duration:680,easing:"cubic-bezier(.38,.05,.18,1)"});
    return ()=>delivery.cancel();
  }, [scene, buyer, visible]);

  return <div ref={pair} className="trade-personas trade-exchange" data-scene={scene}
    data-buyer={buyer?"self":"peer"} role="group" aria-label="You and your trading partner">
    {children}
    {scene!=="inactive"&&<div className="exchange-link" aria-hidden={inspect?undefined:true}>
      {scene!=="dispute"&&<span className="exchange-line"/>}
      {inspect?<EscrowButton key={escrow.trade.id} {...escrow}>{mark}</EscrowButton>:mark}
      {scene!=="dispute"&&<span className="exchange-line"/>}
    </div>}
  </div>;
}
