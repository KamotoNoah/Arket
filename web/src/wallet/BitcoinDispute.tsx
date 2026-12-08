import {useEffect,useRef,useState} from "react";
import {CHAIN} from "../deployment";
import type {Trade} from "../protocol";
import {details,participant,rulingDigest} from "../trade/model";
import {TradeSigningReview} from "../trade/SigningReview";
import {Button,Dialog,Disclosure,Field,Notice} from "../ui/controls";
import type {WalletState} from "./types";
import {bitcoinExitProvider} from "./exit";
import {MAX_RECOVERY_BYTES} from "./recovery";
import {observeBitcoinDispute,type BitcoinDisputeDelivery,verifyBitcoinDispute,type BitcoinDisputePackage,
 type BitcoinDisputeSummary,type BitcoinDisputeObservation} from "./bitcoin-dispute";
import {advertisedRoute,closeOperatorDelivery,deliveryProgress,enqueueWrappedDelivery,onDeliveryChanged,resumeOperatorDelivery} from "./operator-delivery";

import {post} from "../trade/admin-api";
import type {Event} from "nostr-tools/pure";

async function prepareDelivery(trade:Trade,value:BitcoinDisputePackage,role:"buyer"|"seller",wrap:boolean):Promise<{delivery:BitcoinDisputeDelivery;wraps:Event[]}>{
 return (await post("delivery",{trade:trade.id,revision:trade.revision,role,package:value,wrap})).json();
}

// Relay delivery for the operator runs in this tab over the coordinator's
// advertised route. Exact encrypted wraps persist before the first publish;
// the existing outbox retries those bytes while this review stays open.
function RelayDelivery({trade,value}:{trade:Trade;value:BitcoinDisputePackage}){
 const [status,setStatus]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
 const describe=async()=>{
   const progress=await deliveryProgress(trade.id).catch(()=>({events:0,pending:0,replicas:0}));
   if(!progress.events)return "";
   return progress.pending
     ?`Publishing ${progress.events-progress.pending} of ${progress.events} encrypted parts over the delivery relays…`
     :`All ${progress.events} encrypted parts are stored on the delivery relays.`;
 };
 useEffect(()=>{const stop=onDeliveryChanged(()=>{void describe().then(setStatus);});return ()=>{stop();};},[]);
 useEffect(()=>{void describe().then(setStatus);},[]); // A resumed case shows its current progress immediately.
 async function send(role:"buyer"|"seller"){
   if(busy)return;
   setBusy(true);setError("");
   try{
     const route=await advertisedRoute();
     const {delivery,wraps}=await prepareDelivery(trade,value,role,true);
     const attempt=await enqueueWrappedDelivery(delivery,()=>wraps,trade.id,route);
     setStatus(attempt.reused?`This package's ${attempt.events} encrypted parts are already stored; retrying their publication…`
       :`Publishing ${attempt.events} encrypted parts over ${route.length} delivery relays…`);
   }catch(reason){setError(reason instanceof Error&&/too large|delivery relays/.test(reason.message)
     ?reason.message:"The relay delivery could not be started. The encrypted file download still works.");}
   finally{setBusy(false);}
 }
 return <div className="form-stack">
   <div className="action-row">
     <Button disabled={busy} onClick={()=>void send("buyer")}>Send buyer package over relays</Button>
     <Button disabled={busy} onClick={()=>void send("seller")}>Send seller package over relays</Button>
   </div>
   {status&&<p role="status" className="caption">{status}</p>}
   {error&&<Notice tone="danger">{error}</Notice>}
 </div>;
}
function Fee({value}:{value:BitcoinDisputeSummary}){
 return <dl className="value-list"><div><dt>Separate Bitcoin network fee</dt><dd>{value.feeSats.toLocaleString()} sats</dd></div></dl>;
}
async function readPackage(file:File){
 if(file.size>MAX_RECOVERY_BYTES)throw new Error("This Bitcoin package exceeds the supported file size.");
 try{return JSON.parse(await file.text());}catch{throw new Error("Choose a valid Bitcoin recovery package file.");}
}
function download(value:unknown,role:"buyer"|"seller"){
 const url=URL.createObjectURL(new Blob([JSON.stringify(value)],{type:"application/json"}));
 const link=document.createElement("a");link.href=url;link.download=`arket-${role}-bitcoin-dispute.json`;link.click();URL.revokeObjectURL(url);
}
// Only the operator's already authenticated case reaches this surface. Inspect
// public signed material and deliver it; no new payout/fee signature or broadcast.
export function BitcoinDisputeInspection({trade}:{trade:Trade}){
 const selection=useRef(0),[value,setValue]=useState<BitcoinDisputePackage>(),[summary,setSummary]=useState<BitcoinDisputeSummary>();
 // Relay connections and their retry loop live only while this review is
 // open. A reopened case immediately resumes its persisted pending delivery
 // on the route stored with those exact events; no coordinator request.
 useEffect(()=>{
   void resumeOperatorDelivery().catch(()=>{});
   return ()=>closeOperatorDelivery();
 },[]);
 const [observation,setObservation]=useState<BitcoinDisputeObservation>(),[busy,setBusy]=useState(false),[error,setError]=useState("");
 const identity=`${trade.id}:${rulingDigest(details(trade).ruling!)}`;
 useEffect(()=>()=>{selection.current++;},[identity]);
 async function inspect(file:File){
  const version=++selection.current;setBusy(true);setError("");setValue(undefined);setSummary(undefined);setObservation(undefined);
  try{
   const incoming=await readPackage(file) as BitcoinDisputePackage,result=await verifyBitcoinDispute(trade,incoming);
   if(version!==selection.current)return;setValue(incoming);setSummary(result);
  }catch{if(version===selection.current)setError("This package could not be verified against the exact ruling. Check its trade, signatures, inputs and fees.");}
  finally{if(version===selection.current)setBusy(false);}
 }
 async function check(){
  if(!value||busy)return;const version=selection.current;setBusy(true);setError("");setObservation(undefined);
  try{
   const result=await observeBitcoinDispute(trade,value,bitcoinExitProvider,()=>{if(version!==selection.current)throw new Error("Inspection changed.");});
   if(version===selection.current)setObservation(result);
  }catch{if(version===selection.current)setError("Bitcoin confirmation could not be checked. Keep the verified package and try again.");}
  finally{if(version===selection.current)setBusy(false);}
 }
 async function deliver(role:"buyer"|"seller"){
  if(!value||busy)return;
  const version=selection.current;setBusy(true);setError("");
  try{
   const {delivery}=await prepareDelivery(trade,value,role,false);
   if(version===selection.current)download(delivery,role);
  }catch{if(version===selection.current)setError("The recipient's encrypted package could not be prepared. Your signed payout has not changed.");}
  finally{if(version===selection.current)setBusy(false);}
 }
 return <Disclosure title="Bitcoin dispute package">
  <div className="form-stack">
   <p>Inspect a signed payout and prepare an encrypted copy for either trader. Each trader verifies the signed package before use.</p>
   <Field label="Signed Bitcoin dispute package"><input type="file" accept=".json,application/json" onChange={event=>{const file=event.target.files?.[0];event.target.value="";if(file)void inspect(file);}} /></Field>
   {busy&&<p className="loading-status" role="status">Checking the recovery file…</p>}
   {summary&&<><p role="status">{observation?.state==="confirmed"?"Bitcoin confirms this payout and its network fee.":observation?.state==="conflict"?"An input was spent by another transaction. Keep all recovery records; this package cannot establish settlement.":"The signatures and amounts match the ruling. Bitcoin payment is not confirmed."}</p><Fee value={summary}/>
    <div className="action-row"><Button disabled={busy} onClick={()=>void check()}>Check Bitcoin</Button><Button disabled={busy} onClick={()=>void deliver("buyer")}>Download buyer package</Button><Button disabled={busy} onClick={()=>void deliver("seller")}>Download seller package</Button></div>
    <RelayDelivery trade={trade} value={value!}/>
   </>}
   {error&&<Notice tone="danger">{error}</Notice>}
  </div>
 </Disclosure>;
}
export function BitcoinDisputeImport({trade,deliver,relay,probe,execution}:{trade:Trade;deliver:typeof import("./client").wallet.bitcoinDisputeDelivery;relay?:{status:"pending"|"saved"|"failed"|"incomplete";note?:string};probe:typeof import("./client").wallet.bitcoinDisputeState;
 execution?:{state:WalletState;action:typeof import("./client").wallet.bitcoinDispute;onTrade:(trade:Trade)=>void}}){
 const selection=useRef(0),[busy,setBusy]=useState(false),[summary,setSummary]=useState<BitcoinDisputeSummary>(),[duplicate,setDuplicate]=useState(false),[error,setError]=useState(""),[retained,setRetained]=useState(false);
 const identity=`${trade.id}:${rulingDigest(details(trade).ruling!)}`;
 useEffect(()=>()=>{selection.current++;},[identity]);
 // The canonical record, not a live connection, decides what a reopened case shows.
 useEffect(()=>{let alive=true;void probe(trade.id).then(state=>{if(alive)setRetained(state?.status==="saved");}).catch(()=>{});
  return ()=>{alive=false;};},[identity,probe,trade.id]);
 async function receive(file:File){
  const version=++selection.current;setBusy(true);setError("");setSummary(undefined);setDuplicate(false);
  try{
   const delivery=await readPackage(file),result=await deliver(trade,delivery);
   if(version!==selection.current)return;
   if(result.bitcoinDispute)setSummary(result.bitcoinDispute);else setDuplicate(true);
  }catch{if(version===selection.current)setError("This package could not be verified and saved. Keep the file and restore this trade's records before retrying.");}
  finally{if(version===selection.current)setBusy(false);}
 }
 return <><Disclosure title="Bitcoin recovery package"><div className="form-stack">
  <p>Save the platform's encrypted recovery file for this trade. Saving the file does not move funds.</p>
  <Field label="Encrypted Bitcoin dispute package"><input type="file" accept=".json,application/json" onChange={event=>{const file=event.target.files?.[0];event.target.value="";if(file)void receive(file);}} /></Field>
  {busy&&<p className="loading-status" role="status">Verifying and saving your package…</p>}
  {(relay?.status==="saved"||retained)&&<Notice tone="positive">Your wallet verified and saved the signed payment received from the platform.</Notice>}
  {relay?.status==="pending"&&<p role="status" className="caption">A relay delivery is arriving. Its parts are being verified before anything is saved.</p>}
  {relay?.status==="failed"&&<Notice tone="caution">{relay.note??"A relay delivery could not be verified."}</Notice>}
  {relay?.status==="incomplete"&&<p role="status" className="caption">Stored relay deliveries could not be fully checked yet. Any saved package stays saved; the search retries after reconnecting.</p>}
  {summary&&<><Notice tone="positive">Your wallet verified and saved the recovery file.</Notice><Fee value={summary}/></>}
  {duplicate&&!summary&&<Notice tone="positive">This exact package is already saved. Its signatures and reservations are preserved.</Notice>}
  {error&&<Notice tone="danger">{error}</Notice>}
 </div></Disclosure>{execution?<BitcoinDisputeExecution trade={trade} {...execution}/>:details(trade).bitcoin?.handoff&&<HandoffStatus trade={trade}/>}</>;
}

function HandoffStatus({trade}:{trade:Trade}){
 const progress=details(trade).bitcoin?.progress;
 const messages:Record<string,string>={
  checking:"Rechecking earlier Bitcoin transactions.",
  conflict:"A different Bitcoin transaction spent an input. The coordinator paused this payout.",
  unknown_spender:"Bitcoin reports an input spent. The coordinator is checking which transaction spent it.",
  fee:"Current fees exceed the approved rate. The coordinator will retry when fees fall.",
  delay:"Waiting for Bitcoin’s required delay.",
 };
 return <><p>The coordinator has your approved payout. You can close Arket.</p>
  {progress&&<p role="status">{messages[progress.stage]??`Waiting for Bitcoin confirmation · Step ${progress.step} of ${progress.total}.`} {progress.txid&&<a href={CHAIN.bitcoinURL.replace(/\/api$/,"")+"/tx/"+progress.txid} target="_blank" rel="noreferrer">View transaction</a>}</p>}
 </>;
}

// The existing dialog/values/status system answers one question: which exact
// awards and separate Bitcoin fees am I authorizing?
function BitcoinDisputeExecution({trade,state,action,onTrade}:{trade:Trade;state:WalletState;action:typeof import("./client").wallet.bitcoinDispute;onTrade:(trade:Trade)=>void}){
 const [busy,setBusy]=useState(false),[error,setError]=useState(""),[open,setOpen]=useState(false),selection=useRef(0);
 const current=state.bitcoinDispute?.trade===trade.id?state.bitcoinDispute:undefined,review=current?.review;
 useEffect(()=>()=>{selection.current++;},[trade.id]);
 if(!state.bitcoinDisputesAcceptance)return null;
 const executor=details(trade).executor;
 async function run(kind:Parameters<typeof action>[1]){
  if(busy)return;const version=selection.current;setBusy(true);setError("");
  try{
   const result=await action(trade,kind,kind==="approve"?review?.id:current?.packageID);
   if(version!==selection.current)return;
   if(result.trade)onTrade(result.trade);
   if(result.bitcoinPackage&&executor)download(result.bitcoinPackage,executor);
   if(kind==="review")setOpen(result.state?.bitcoinDispute?.phase==="review");
   if(kind==="approve")setOpen(false);
  }catch(reason){if(version===selection.current)setError(reason instanceof Error?reason.message:"This Bitcoin action could not finish. Your exact saved work is retained.");}
  finally{if(version===selection.current)setBusy(false);}
 }
 const accepted=!!details(trade).bitcoin?.handoff;
 return <Disclosure title="Onchain dispute settlement"><div className="form-stack">
  {accepted?<HandoffStatus trade={trade}/>:<p>Review the payout and fees before approving. Bitcoin requires several confirmations and a waiting period.</p>}
  {!accepted&&!current?.packageID&&<Button disabled={busy} onClick={()=>void run("review")}>{busy?"Preparing exact fees…":"Choose Bitcoin and review fees"}</Button>}
  {!accepted&&current?.stage&&<p role="status">{current.stage}</p>}
  {current?.packageID&&<div className="action-row">
   {!accepted&&<Button variant="primary" disabled={busy} onClick={()=>void run("handoff")}>Check handoff</Button>}
   <Button disabled={busy} onClick={()=>void run("export")}>Download signed payment</Button>
  </div>}
  {error&&<Notice tone="danger">{error}</Notice>}
 </div><Dialog open={open&&!!review&&!accepted} title="Review Bitcoin settlement" onClose={()=>{if(!busy)setOpen(false);}}
  footer={<div className="action-row"><Button disabled={busy} onClick={()=>setOpen(false)}>Back</Button><Button variant="primary" disabled={busy||!review} onClick={()=>void run("approve")}>{busy?"Sending approved payout…":"Approve and send to coordinator"}</Button></div>}>
  {review&&<div className="form-stack">
   {executor&&<TradeSigningReview trade={trade} action="bitcoin_ruling" actor={participant(trade,executor).actor}/>}
   <dl className="value-list">
   {!executor&&review.awards.map(award=><div key={award.owner}><dt>{award.owner==="arbiter"?"Platform dispute fee":`${award.owner==="buyer"?"Buyer":"Seller"} receives`}</dt><dd>{award.sats.toLocaleString()} sats</dd></div>)}
   <div><dt>Payout network fee</dt><dd>{review.feeSats.toLocaleString()} sats</dd></div>
   <div><dt>Escrow unrolling network fees</dt><dd>{review.ancestorFeeSats.toLocaleString()} sats</dd></div>
   <div><dt>Total separate Bitcoin fee</dt><dd>{review.totalFeeSats.toLocaleString()} sats</dd></div>
  </dl><p>Network fees come from your separate Bitcoin fee inputs. The awards stay unchanged. Keep Arket open until the coordinator confirms receipt.</p>
  {review.awards.filter(award=>award.sats>0&&(award.owner==="buyer"||award.owner==="seller")).map(award=>{
   const role=award.owner as "buyer"|"seller",address=participant(trade,role).bitcoinAddress;
   return address&&<div key={role}><p>{role==="buyer"?"Buyer":"Seller"} Bitcoin payout address</p><code>{address}</code></div>;
  })}
  <Disclosure title="Fee change destination"><code>{review.feeAddress}</code></Disclosure>
  {error&&<Notice tone="danger">{error}</Notice>}</div>}
 </Dialog></Disclosure>;
}
