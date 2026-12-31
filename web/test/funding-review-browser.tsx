import {act,useState,type ComponentProps} from "react";
import {createRoot} from "react-dom/client";
import {labFixture,labRate,LAB_TIME} from "../src/dev/trade-scenes";
import {details} from "../src/trade/model";
import type {FundingRequest} from "../src/trade/funding-request";
import {TradeRoom,type TradeRoomActions} from "../src/trade/TradeRoom";
import {wallet} from "../src/wallet/client";
import {FinancialPending,PublishRefusal} from "../src/wallet/types";

export type Scenario="live"|"sale-balance"|"expired"|"clock-entry"|"clock"|"preparing"|"clock-preparing"|"terms"|"session"|"actor"|
 "return-open"|"return-seller"|"clock-return"|"return-preparing"|"clock-return-preparing"|"return-retry"|
 "retry"|"receive"|"receive-expired"|"reserved"|"pending"|"match"|"reprice"|"removed"|"pending-match"|"late-pairing"|
 "take-receive"|"take-revision"|"take-terms"|"take-session"|"take-actor"|"take-hidden"|"take-shortfall"|"take-repriced"|"take-unavailable"|"take-rate-error";

export async function fundingReviewProbe(scenario:Scenario){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 wallet.lock();
 const taking=scenario.startsWith("take-")||scenario==="match"||scenario==="reprice"||scenario==="removed"||scenario==="pending-match";
 const returning=scenario.includes("return");
 const sellerReturn=scenario==="return-seller";
 const {trade,state,actor}=labFixture(sellerReturn?{scene:"matched",maker:"buyer",viewer:"seller"}:returning?{scene:"matched",maker:"seller",viewer:"buyer"}:
  taking?{scene:"listed",maker:"seller",viewer:"buyer"}:scenario==="sale-balance"?{scene:"draft",maker:"seller",viewer:"seller"}:
  {scene:"draft",maker:"buyer",viewer:"buyer"});
 const terms=details(trade),expiry=(returning?terms.fundingDeadline!:terms.draftExpiresAt!)*1000;
 const host=document.createElement("div");document.body.append(host);
 const root=createRoot(host);
 const clock=Date.now;
 let now=taking?LAB_TIME:expiry-1000;
 const wallClock=scenario.startsWith("clock");
 if(wallClock)Date.now=()=>now;
 let release!:()=>void,preparations=0,checks=0;
 const ready=new Promise<void>(resolve=>{release=resolve;});
 const calls:string[]=[];
 const actions:TradeRoomActions={...wallet,prepareTrade:async()=>{},
  prepareMarketplace:async()=>{preparations++;if(scenario!=="retry"&&scenario!=="pending-match"&&scenario!=="late-pairing")await ready;},
  tradeAction:async({action,trade,fundingClosure})=>{
   if(action==="sync"){
    if(details(trade).funding){checks++;throw new FinancialPending("Checking saved deposit.");}
    return {};
   }
   calls.push(fundingClosure?"closure":action);
   if(scenario==="pending-match"||scenario==="late-pairing")await ready;
   if(scenario==="return-retry"&&calls.length===1)throw Error("Return unavailable.");
   if(scenario==="retry")throw new PublishRefusal({kind:"wallet"},"Could not publish.");
   return {};
  },tradeChat:async()=>({messages:[]}),
 };
 let funding:FundingRequest|undefined,credit!:()=>void,refreshes=0;
 function Room(props:ComponentProps<typeof TradeRoom>){
  const [request,setRequest]=useState<FundingRequest>();
  funding=request;
  credit=()=>setRequest(current=>current&&{...current,phase:"funded"});
  return <TradeRoom {...props} funding={request} onFunding={setRequest}/>;
 }
 const show=({value=trade,owner=actor,next=state,available=true,visible=true}={})=>act(async()=>root.render(
  <Room trade={value} ownActor={owner} state={next} wallet={actions} visible={visible} readRate={async(_currency,_signal,refresh)=>{
   if(refresh&&scenario.startsWith("take-")){
    refreshes++;
    await ready;
    if(scenario==="take-rate-error")throw Error("Rate unavailable");
    if(scenario==="take-repriced")return labRate("USD",now,"62500");
   }
   return labRate("USD",now);
  }}
   onTrade={()=>{}} onActor={()=>{}} onWallet={()=>{}} onRecovery={()=>{}} chatRevision={0} receivedAt={0}
   at={wallClock?undefined:now} available={available} availability={{state:()=>undefined,change:async()=>{}}}/>));
 const button=(label:string)=>[...document.querySelectorAll("button")].find(b=>b.textContent?.includes(label));
 const click=(label:string)=>act(async()=>{
  const target=button(label);
  if(!target||target.disabled)throw Error("Unavailable button: "+label);
  target.click();
 });
 const entry=taking?"and accept offer":"and publish offer",confirm="sats to escrow";
 const snapshot=()=>({calls,preparations,expired:host.textContent?.includes("This draft has expired."),
  entry:!!button(entry),confirm:!!button(confirm)&&!button(confirm)?.disabled,retry:!!button("Try again"),
  reprice:!!button("Review current price"),receiving:!!funding});
 try{
  if(scenario==="late-pairing"){
   now=LAB_TIME;
   const before=labFixture({scene:"buyer-funded",maker:"seller",viewer:"seller"});
   const paired=labFixture({scene:"seller-funded",maker:"seller",viewer:"seller"});
   const reported=labFixture({scene:"payment_sent",maker:"seller",viewer:"seller"});
   const quiet=()=>!host.querySelector('[data-trade-state] :is([role="status"],[role="progressbar"])');
   const pending=(value:typeof trade,phase?:"matched")=>show({value,owner:before.actor,next:{...before.state,
    tradeFeedback:{[value.id]:{id:value.id,stage:"Securing your trade…",pending:true,intent:"secure",phase}}}});
   await show({value:before.trade,owner:before.actor,next:before.state});
   await click("Lock 100,000 sats");await click("Confirm and secure trade");
   const locking=host.querySelector("#trade-next-action")?.textContent;
   await pending(paired.trade,"matched");
   const duringCommand=quiet();
   await act(async()=>release());
   const duringFeedback=quiet();
   await act(async()=>root.render(null));
   await show({value:paired.trade,owner:paired.actor,next:paired.state});
   const reopened=quiet();
   // A late stage-only callback has no phase to compare against the receipt.
   await pending(reported.trade);
   return {calls,locking,duringCommand,duringFeedback,reopened,release:!!button("Release Bitcoin"),stale:host.textContent?.includes("Locking your Bitcoin")};
  }
  if(scenario==="pending-match"){
   const offer={...trade,minimum_sats:"80000",details:JSON.stringify({...terms,minimumFiat:"8000"})};
   await show({value:offer});
   await click(entry);await click(confirm);
   // Removal can race the private match after submission. A later public
   // revision also resets the editable amount, which must not affect review.
   await show({value:{...offer,revision:"2"},available:false,next:{...state,
    tradeFeedback:{[trade.id]:{id:trade.id,stage:"Securing your trade…",intent:"match",pending:true}}}});
   const result={...snapshot(),amounts:host.querySelector(".trade-principal")?.textContent,
     status:host.querySelector("#trade-next-action")?.textContent,unavailable:host.textContent?.includes("no longer available"),
     editable:!!host.querySelector(".trade-actions input")};
   await act(async()=>release());
   return result;
  }
  if(returning){
   await show();
   await click("Cancel trade");
   const penalty="Cancel and pay 5,000 sats";
   if(scenario==="return-open"||sellerReturn){
    now=expiry;
    await show();
    if(!button(penalty)?.disabled)throw Error("Stale cancellation still available.");
    await click("Back to trade");
   }else{
    if(scenario==="clock-return")now=expiry;
    if(scenario==="return-retry")release();
    await click(penalty);
    now=expiry;
    if(!wallClock)await show();
   }
   await act(async()=>release());
   await show();
   const before={calls:[...calls],preparations};
   await click(preparations?"Review return again":"Recover locked funds");
   const dialog=document.querySelector("dialog[open]"),review=dialog?.textContent;
   const amount=sellerReturn?"105,000":"5,000";
   const outputs=dialog?.querySelectorAll('[data-signing-node="output"]');
   if(outputs?.length!==1||!outputs[0].textContent?.includes(`To ${sellerReturn?"seller":"buyer"}${amount} sats`))throw Error("Wrong return diagram: "+review);
   if(button(penalty)||!review?.includes(`Your contribution returned${amount} sats`)||
      !review.includes("Your share of the maker’s deposit2,500 sats"))throw Error("Missing full return review: "+review);
   await click("Return my funds");
   return {before,calls,preparations};
  }
  if(scenario==="reserved"){
   now=expiry;
   const saved={...terms,funding:{[actor]:{operation:"saved",locks:[]}}};
   await show({value:{...trade,details:JSON.stringify(saved)}});
   const initial=checks;
   await click("Check progress");
   return {...snapshot(),checkedAgain:checks>initial};
  }
  if(scenario.startsWith("take-")){
   await show({next:{...state,availableSats:"0"}});
   await click("Receive 5,000 sats");
   if(funding?.action!=="match")throw Error("Expected a take top-up.");
   await show({next:{...state,availableSats:"5000"}});
   await act(async()=>credit());
   if(refreshes!==1||button("Back to trade"))throw Error("Expected one fresh rate before review.");
   switch(scenario){
    case "take-revision":await show({value:{...trade,revision:"3"}});break;
    case "take-terms":await show({value:{...trade,details:JSON.stringify({...terms,generation:"new-generation"})}});break;
    case "take-session":await show({next:{...state,sessionActor:"new-session"}});break;
    case "take-actor":await show({owner:"another identity"});break;
    case "take-hidden":await show({visible:false});await show();break;
    case "take-shortfall":await show({next:{...state,availableSats:"2000"}});break;
    case "take-unavailable":await show({next:{...state,availableSats:undefined}});break;
   }
   await act(async()=>release());
   const result={...snapshot(),review:!!button("Back to trade"),shortfall:!!button("Receive 3,000 sats")};
   if(result.review)await click("Back to trade");
   await show();
   return {...result,reopened:!!button("Back to trade")};
  }
  if(scenario==="receive"||scenario==="receive-expired"){
   await show({next:{...state,availableSats:"0"}});
   await click("Receive 5,000 sats");
   if(funding?.action!=="publish")throw Error("Expected a publication top-up.");
   if(scenario==="receive-expired")now=expiry;
   await show();
   await act(async()=>credit());
   return snapshot();
  }
  await show();
  if(scenario==="clock-entry")now=expiry;
  await click(entry);
  if(scenario==="clock-entry")return snapshot();
  if(!snapshot().confirm)throw Error("Expected an open review.");
  if(scenario==="sale-balance"){
   await show({next:{...state,availableSats:"4999"}});
   if(snapshot().confirm)throw Error("A short deposit must still block publication.");
   await show({next:{...state,availableSats:"5000"}});
  }
  if(scenario==="expired"){now=expiry;await show();return snapshot();}
  if(scenario==="clock")now=expiry;
  await click(confirm);
  switch(scenario){
   case "retry":
    if(!button("Try again"))throw Error("Expected a wallet retry.");
    now=expiry;await show();break;
   case "preparing":now=expiry;await show();break;
   case "clock-preparing":now=expiry;break;
   case "terms":await show({value:{...trade,details:JSON.stringify({...terms,generation:"new-generation"})}});break;
   case "session":await show({next:{...state,sessionActor:"new-session"}});break;
   case "actor":await show({owner:"another identity"});break;
   case "pending":await show({next:{...state,tradeFeedback:{[trade.id]:{id:trade.id,stage:"Checking deposit",pending:true,funding:true}}}});break;
   case "removed":await show({available:false});break;
   case "reprice":now+=14*60_000;await show();break;
  }
  await act(async()=>release());
  return snapshot();
 }finally{
  Date.now=clock;
  await act(async()=>root.unmount());host.remove();
 }
}
