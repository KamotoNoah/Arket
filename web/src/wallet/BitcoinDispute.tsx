import {useEffect,useRef,useState} from "react";
import {CHAIN,NETWORK} from "../deployment";
import type {Trade} from "../protocol";
import {details,participant,rulingUsesBitcoin} from "../trade/model";
import {TradeSigningReview} from "../trade/SigningReview";
import {Button,Dialog,Disclosure,Notice} from "../ui/controls";
import {RecoveryFailure,type WalletState} from "./types";
import {ReceiveCode} from "./ReceiveCode";
import type {ExitFunding} from "./bitcoin-exit-funding";
import {escrowWait,exitProgress,exitSequence} from "./exit-timing";
import {ExitActivity} from "./ExitActivity";

export function ExitStatus({trade,operator=false}:{trade:Trade;operator?:boolean}){
 const d=details(trade);
 if(d.bitcoin?.handoff)return <HandoffStatus trade={trade} operator={operator}/>;
 const signer=d.executor==="buyer"||d.executor==="seller"?d.executor:undefined;
 const eligible=d.approvers==="either"?"Either trader":d.approvers==="buyer"?"The buyer":"The seller";
 return <><p role="status">{d.bitcoin?"The trader approved the unilateral exit. Waiting for their wallet to send the payout.":
  signer&&rulingUsesBitcoin(trade)?`The ${signer} chose a unilateral exit. Waiting for the ${signer} to approve the fees.`:
  `Unilateral exit is open. ${eligible} can choose it in the trade and approve the network fees.`}</p>
  <p className="caption">{escrowWait(d.delay)}</p></>;
}

export function BitcoinDispute({trade,execution}:{trade:Trade;
 execution?:{state:WalletState;action:typeof import("./client").wallet.bitcoinDispute;onTrade:(trade:Trade)=>void}}){
 return execution?.state.bitcoinDisputesAcceptance&&!details(trade).bitcoin?.handoff
  ?<BitcoinDisputeExecution trade={trade} {...execution}/>
  :<ExitStatus trade={trade}/>;
}

function HandoffStatus({trade,operator=false}:{trade:Trade;operator?:boolean}){
 const {bitcoin,delay,locks}=details(trade);
 if(trade.state==="resolved"&&bitcoin?.observed)return <p>The unilateral exit is confirmed.</p>;
 const progress=bitcoin?.progress,status=exitProgress(progress,delay,locks);
 return <>
  <Notice title={status.title} tone={status.paused?"caution":"neutral"}>
   {status.message} {progress?.txid&&<a href={CHAIN.bitcoinURL.replace(/\/api$/,"")+"/tx/"+progress.txid} target="_blank" rel="noreferrer">{status.link}</a>}
  </Notice>
  <p>{operator||status.paused?"The coordinator received the approved payout.":"The coordinator has your approved payout. You can close Arket."}</p>
  {progress&&progress.total>1&&<Disclosure title={`What are the ${progress.total} steps?`}>
   <p>{exitSequence(progress.total)} Each step can include a separate transaction to pay its network fee.</p>
  </Disclosure>}
 </>;
}

function ExitPlan({steps,delay}:{steps:number;delay:number}){
 return <Notice title={steps===1?"1 step to payout":`${steps} steps to payout`}>
  {exitSequence(steps)} {escrowWait(delay)}
 </Notice>;
}

function exitError(reason:unknown){
 const fallback="Arket couldn’t finish the unilateral exit. Your saved progress is safe. Try again.";
 if(!(reason instanceof Error))return fallback;
 if(/package|relay|replica/i.test(reason.message))return "Arket couldn’t verify the saved trade. Check your connection and try again. If this continues, check Settings → Recovery & access.";
 return reason.message.replace(/^Financial (.)/,(_,first:string)=>first.toUpperCase()).replace(/Bitcoin fee/g,"Network fee")
  .replace(/Bitcoin network/g,"network").replace(/Bitcoin/g,"Unilateral exit");
}

function FundingInstructions({funding,unchanged,delay}:{funding:ExitFunding;unchanged:boolean;delay:number}){
 const {address,topUp,pending,confirmed,totalFeeSats,feeRate}=funding;
 const network=NETWORK==="mutinynet"?"Mutinynet":"Mainnet";
 return <div className="exit-funding">
  <div className="caption">{network} · {feeRate} sat/vB</div>
  <ExitPlan steps={funding.steps} delay={delay}/>
  <dl className="value-list">
   <div><dt>Total network fees</dt><dd>{totalFeeSats.toLocaleString()} sats</dd></div>
   {confirmed>0&&<div><dt>Available for fees</dt><dd>{confirmed.toLocaleString()} sats</dd></div>}
  </dl>
  {pending>0?<div role="status">
   <h3>Waiting for confirmation</h3>
   <p>Your wallet sees {pending.toLocaleString()} sats on the way. Wait for confirmation, then choose Check funding.</p>
  </div>:<>
   <div aria-live="polite">
    <h3>Send at least {topUp.toLocaleString()} sats</h3>
    <p>One payment to your onchain address below covers all exit fees. Once it confirms, choose Check funding.</p>
   </div>
   {unchanged&&<p role="status">No new payment found yet. If you just sent one, wait and check again.</p>}
  </>}
  <p className="caption">The minimum accounts for your available balance and leaves at least 546 sats in your wallet as change. You’ll review the fees before approving the payout.</p>
  {pending===0&&<ReceiveCode value={address} variant="secondary"/>}
 </div>;
}

function BitcoinDisputeExecution({trade,state,action,onTrade}:{trade:Trade;state:WalletState;action:typeof import("./client").wallet.bitcoinDispute;onTrade:(trade:Trade)=>void}){
 const [activity,setActivity]=useState(""),[error,setError]=useState(""),[open,setOpen]=useState(false),selection=useRef(0);
 const [unchanged,setUnchanged]=useState(false);
 const d=details(trade);
 const current=state.bitcoinDispute?.trade===trade.id&&state.bitcoinDispute.ruling===d.ruling?.command.command_id?state.bitcoinDispute:undefined,review=current?.review,funding=current?.funding;
 useEffect(()=>()=>{selection.current++;},[trade.id]);
 const executor=d.executor;
 const selected=rulingUsesBitcoin(trade)||!!current;
 const busy=!!activity,dialogOpen=open&&!!(funding||review);
 async function run(kind:"review"|"approve"|"handoff"){
  if(busy)return;const version=selection.current;
  setActivity("Checking your wallet…");setError("");setUnchanged(false);
  try{
   const result=await action(trade,kind,kind==="approve"?review?.id:current?.packageID,({exitStage})=>{
    if(version===selection.current&&exitStage)setActivity(exitStage);
   });
   if(version!==selection.current)return;
   if(result.trade)onTrade(result.trade);
   if(kind==="review"){
    const next=result.state?.bitcoinDispute;
    setOpen(next?.phase==="review"||next?.phase==="funding");
    setUnchanged(!!(open&&funding&&next?.funding&&funding.address===next.funding.address&&
      !funding.pending&&!next.funding.pending&&funding.confirmed===next.funding.confirmed));
   }
   if(kind==="approve")setOpen(false);
  }catch(reason){
   if(version!==selection.current)return;
   if(reason instanceof RecoveryFailure&&reason.issue.kind==="unavailable"){
    const service=reason.issue.service?` at ${reason.issue.service}`:"";
    const next=kind==="review"?"No payout was sent. Resume the fee review when connected.":"Keep this wallet open and retry when connected.";
    setError(`Arket couldn’t verify your backup${service}. ${next} If this continues, check Settings → Recovery & access.`);
   }else setError(exitError(reason));
  }
  finally{if(version===selection.current)setActivity("");}
 }
 return <><div className="form-stack">
  {!current?.packageID&&<p>{selected?"You chose a unilateral exit.":"Choosing a unilateral exit locks in this payout method."} You pay the network fees separately. You’ll review them before approving the payout.</p>}
  {!current?.packageID&&<Notice title="How long will it take?">Moving escrow on-chain can take hours. {escrowWait(d.delay)}</Notice>}
  {busy&&!dialogOpen&&<ExitActivity message={activity}/>}
  {!busy&&!current?.packageID&&<Button variant="primary" onClick={()=>void run("review")}>{selected?"Resume fee review":"Choose unilateral exit and review fees"}</Button>}
  {!busy&&current?.packageID&&<>
   <p role="status">Your signed payout is saved. Continue sending it to the coordinator.</p>
   <Button variant="primary" onClick={()=>void run("handoff")}>Resume sending payout</Button>
  </>}
  {error&&!dialogOpen&&<Notice tone="danger">{error}</Notice>}
 </div>
 <Dialog open={open&&!!funding} title="Fund unilateral exit" onClose={()=>{if(!busy)setOpen(false);}}
  footer={busy?<ExitActivity message={activity}/>:<div className="action-row">
   <Button onClick={()=>setOpen(false)}>Back</Button>
   <Button variant="primary" onClick={()=>void run("review")}>Check funding</Button>
  </div>}>
  {error?<Notice tone="danger">{error}</Notice>:funding&&<FundingInstructions funding={funding} unchanged={unchanged} delay={d.delay}/>}
 </Dialog>
 <Dialog open={open&&!!review} title="Review unilateral exit" onClose={()=>{if(!busy)setOpen(false);}}
  footer={busy?<ExitActivity message={activity}/>:<div className="action-row"><Button onClick={()=>setOpen(false)}>Back</Button><Button variant="primary" disabled={!review} onClick={()=>void run("approve")}>Approve and send to coordinator</Button></div>}>
  {review&&<div className="form-stack">
   <ExitPlan steps={review.steps} delay={d.delay}/>
   {executor&&<TradeSigningReview trade={trade} action="bitcoin_ruling" actor={participant(trade,executor).actor}/>}
   <dl className="value-list">
   {!executor&&review.awards.map(award=><div key={award.owner}><dt>{award.owner==="arbiter"?"Platform dispute fee":`${award.owner==="buyer"?"Buyer":"Seller"} receives`}</dt><dd>{award.sats.toLocaleString()} sats</dd></div>)}
   <div><dt>Payout network fee</dt><dd>{review.feeSats.toLocaleString()} sats</dd></div>
   <div><dt>Escrow unrolling network fees</dt><dd>{review.ancestorFeeSats.toLocaleString()} sats</dd></div>
   <div><dt>Total network fees</dt><dd>{review.totalFeeSats.toLocaleString()} sats</dd></div>
  </dl><p>Your wallet has enough to cover all network fees. The awards stay unchanged. Keep Arket open until the coordinator confirms receipt.</p>
  {review.awards.filter(award=>award.sats>0&&(award.owner==="buyer"||award.owner==="seller")).map(award=>{
   const role=award.owner as "buyer"|"seller",address=participant(trade,role).bitcoinAddress;
   return address&&<div key={role}><p>{role==="buyer"?"Buyer":"Seller"} payout address</p><code>{address}</code></div>;
  })}
  <Disclosure title="Fee change destination"><code>{review.feeAddress}</code></Disclosure>
  {error&&<Notice tone="danger">{error}</Notice>}</div>}
 </Dialog></>;
}
