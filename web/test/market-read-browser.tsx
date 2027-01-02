import {createRoot} from "react-dom/client";
import {act} from "react";
import {useMarket} from "../src/trade/useMarket";
import {wallet} from "../src/wallet/client";
import {all,rememberTrades} from "../src/trade/storage";
import {POLICY,NETWORK,COORDINATOR,type Trade,type Change} from "../src/protocol";
import {TradeRoom,type TradeRoomActions} from "../src/trade/TradeRoom";
import {OfferAvailabilityControls,OwnedOffers,useOfferAvailability,type OfferAction} from "../src/trade/TradeLists";
import {offerActions} from "../src/trade/offer-actions";
import type {WalletReply} from "../src/wallet/types";
import {labCommand,labFixture,labRate,LAB_TIME} from "../src/dev/trade-scenes";
import {details,tradeMembershipRequired} from "../src/trade/model";

const wait=()=>new Promise<void>(resolve=>setTimeout(resolve,0));
const until=async(check:()=>boolean)=>{
 const deadline=performance.now()+10_000;
 while(!check()){
  if(performance.now()>=deadline)throw new Error("Market read fixture did not converge.");
  await act(wait);
 }
};
const deferred=()=>{let resolve!:(trade:Trade)=>void;const promise=new Promise<Trade>(done=>resolve=done);return {promise,resolve};};

export async function chatReceiptProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const host=document.createElement("div"),dialog=document.createElement("dialog");
 document.body.replaceChildren(host,dialog);
 const root=createRoot(host);
 const {trade,actor,state}=labFixture({scene:"funded",maker:"buyer",viewer:"seller"});
 const batches:string[][]=[];
 const messages=[
  {id:"mine",actor,text:"Sent earlier",pending:false,read:true},
  ...["older","long","first","second"].map(id=>({id,actor:trade.maker,text:id==="long"?"line\n".repeat(20):id,pending:false})),
 ];
 const actions:TradeRoomActions={...wallet,tradeAction:async()=>({}),prepareMarketplace:async()=>{},escrowRenewal:async()=>({}),
  tradeChat:async(_,after)=>({messages:after?[]:messages}),
  markChatRead:async(_,ids)=>{batches.push(ids);return {};},
 };
 const render=(readReceipts?:boolean,connected=true)=>act(async()=>root.render(<>
  <style>{`
   .chat-transcript {position:fixed;top:0;left:0;z-index:10;width:270px;height:100px;overflow:auto}
   .chat-message-author {display:none}
   .chat-message p {margin:0;white-space:pre;line-height:20px;min-height:50px}
  `}</style>
  <TradeRoom trade={trade} ownActor={actor} state={{...state,readReceipts,connected}} at={LAB_TIME}
    wallet={actions} readRate={async()=>labRate()} onTrade={()=>{}} onActor={()=>{}} onWallet={()=>{}}
    onRecovery={()=>{}} chatRevision={0} receivedAt={0} availability={{state:()=>undefined,change:async()=>{}}}/>
 </>));
 const receipt=()=>host.querySelector(".chat-receipt")?.getAttribute("aria-label");
 // Leave a stationary transcript in view past the read delay for each guard.
 const count=async()=>{await act(()=>new Promise<void>(done=>setTimeout(done,500)));return batches.length;};
 try{
  dialog.showModal();
  await render();
  const read=receipt(),covered=await count();
  dialog.close();
  await until(()=>batches.length>=1);
  await render(false);
  const sent=receipt();
  const log=host.querySelector<HTMLElement>(".chat-transcript")!;
  log.scrollTop=host.querySelector<HTMLElement>('[data-unread-chat="long"]')!.offsetTop+10;
  const disabled=await count();
  await render(true,false);
  const disconnected=await count();
  Object.defineProperty(document,"hasFocus",{value:()=>false,configurable:true});
  await render(true);
  const background=await count();
  Reflect.deleteProperty(document,"hasFocus");
  window.dispatchEvent(new Event("focus"));
  await until(()=>batches.length>=2);
  return {read,sent,covered,disabled,disconnected,background,batches};
 }finally{
  Reflect.deleteProperty(document,"hasFocus");
  await act(async()=>root.unmount());
 }
}

export async function disputeRenewalProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 const {trade,state,actor}=labFixture({scene:"disputed",maker:"buyer",viewer:"seller"});
 const terms=details(trade);terms.followUpAt=Math.floor(Date.now()/1000)-60;
 const disputed={...trade,details:JSON.stringify(terms)};
 let checks=0,recoveryOpened=false;
 const actions:TradeRoomActions={...wallet,prepareMarketplace:async()=>{},tradeAction:async()=>({}),tradeChat:async()=>({messages:[]}),
  escrowRenewal:async()=>{
   checks++;
   if(checks===1)throw new Error("The renewal service could not be reached.");
   if(!recoveryOpened)throw new Error(tradeMembershipRequired);
   return {};
  }};
 const render=(revision:number)=>root.render(<TradeRoom trade={disputed} ownActor={actor} state={{...state,recoveryRevision:revision}}
  wallet={actions} readRate={async()=>labRate()} onTrade={()=>{}} onActor={()=>{}} onWallet={()=>{}}
  onRecovery={()=>{recoveryOpened=true;render(1);}} chatRevision={0} receivedAt={0}
  availability={{state:()=>undefined,change:async()=>{}}}/>);
 const button=(name:string)=>[...host.querySelectorAll("button")].find(item=>item.textContent===name);
 try{
  await act(async()=>render(0));
  const summary=[...host.querySelectorAll("summary")].find(item=>item.textContent==="Escrow details")!;
  const retry=button("Check escrow renewal")!;
  const quiet=!retry.checkVisibility()&&!!host.querySelector("textarea")&&!host.textContent?.includes("If payment is still unresolved");
  await act(async()=>summary.click());
  await act(async()=>retry.click());
  const recovery=button("Open backup & recovery")!;
  const actionable=recovery.checkVisibility()&&!button("Check escrow renewal");
  await act(async()=>recovery.click());
  await until(()=>checks===3);
  await act(async()=>render(1));
  return {quiet,actionable,recoveryOpened,checks,cleared:!button("Open backup & recovery")&&!host.textContent?.includes("Escrow details")};
 }finally{await act(async()=>root.unmount());host.remove();}
}

export async function tradeFailureProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 const fixture=labFixture({scene:"buyer-funded",maker:"seller",viewer:"seller"});
 const {state,actor}=fixture;
 const {trade}=fixture;
 const terms=details(trade);
 const calls:string[]=[];
 const actions:TradeRoomActions={...wallet,prepareMarketplace:async()=>{},
  tradeAction:async({action})=>{
   calls.push(action);
   if(action==="sync")return {};
   throw new Error("Financial trade: fixture refusal");
  },
  tradeChat:async()=>({messages:[]}),
 };
 const availability={state:()=>undefined,change:async()=>{}};
 const button=(label:string)=>Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(node=>node.textContent?.trim()===label);
 const click=async(label:string)=>{
  const target=button(label);if(!target||target.disabled)throw new Error("Cannot click "+label);
  await act(async()=>target.click());
 };
 const show=(value:Trade,next=state,connectionProblem=false)=>act(async()=>root.render(
  <TradeRoom trade={value} ownActor={actor} state={next} wallet={actions} readRate={async()=>labRate()}
   onTrade={()=>{}} onActor={()=>{}} onWallet={()=>{}} onRecovery={()=>{}} chatRevision={0} receivedAt={0} at={LAB_TIME}
   availability={availability} connectionProblem={connectionProblem}/>));
 try{
  wallet.lock();
  const stalled=()=>({
    lockDisabled:button("Lock 100,000 sats")?.disabled,
    topUp:!!button("Receive 100,000 sats")||host.textContent?.includes("more sats"),
    checking:host.textContent?.includes("Checking your available funds"),
    walletAction:!!button("Open wallet"),
  });
  await show(trade,{...state,availableSats:"0"},true);
  const offline=stalled();
  await show(trade,{...state,connected:false,availableSats:"0",preparation:{phase:"paused"}});
  const paused=stalled();
  await show(trade,{...state,connected:false,availableSats:"0",preparation:{phase:"connecting"}});
  const opening=host.textContent?.includes("Opening your wallet")&&!stalled().checking;
  await show(trade,{...state,availableSats:"0"});
  const freshShortfall=!!button("Receive 100,000 sats");
  await show(trade);
  await click("Cancel trade");await click("Cancel and pay 5,000 sats");
  const cancellationRetry=!!button("Review cancellation again")&&!button("Cancel trade");
  const wrongRetry=!!button("Review funding again")||!!button("Retry funding");
  await click("Lock 100,000 sats");await click("Confirm and secure trade");
  const singleFundingRetry=!button("Lock 100,000 sats")&&!button("Check progress");
  await show({...trade,revision:"2"});
  const sameStepRetry=!!button("Review funding again")&&host.textContent?.includes("Financial trade: fixture refusal");
  await click("Review funding again");
  const reviewOpen=document.querySelector("dialog[open]")?.textContent?.includes("Secure trade?");
  await show({...trade,revision:"2"},state,true);
  const staleApproval=button("Confirm and secure trade")?.disabled;
  const funded=labFixture({scene:"funded",maker:"seller",viewer:"seller"}).trade;
  await show({...funded,revision:"3"});
  const previousFailure=host.textContent?.includes("Financial trade: fixture refusal");
  const approval=labCommand("pair_bond",actor,{securePrincipal:trade.principal_sats});
  const approved={...trade,details:JSON.stringify({...terms,outcome:"pairing",pairingConsent:approval})};
  await act(async()=>root.render(null));
  await show(approved,{...state,tradeFeedback:{[trade.id]:{id:trade.id,stage:"Securing your trade…",intent:"secure",funding:true,pending:true}}});
  const duplicateFunding=!!button("Lock 100,000 sats");
  const busyStatus=host.querySelector("#trade-next-action")?.textContent;
  await show(approved,{...state,tradeFeedback:{[trade.id]:{id:trade.id,stage:"Securing your trade…",intent:"secure",funding:true,pending:false,
   blocked:"wallet-payment",error:"Check the earlier wallet payment before locking more funds."}}},true);
  const blockedStatus=host.querySelector("#trade-next-action")?.textContent;
  return {offline,paused,opening,freshShortfall,cancellationRetry,wrongRetry,singleFundingRetry,sameStepRetry,previousFailure,reviewOpen,staleApproval,calls,duplicateFunding,busyStatus,blockedStatus,
   walletAction:!!button("Check wallet payment"),
   exactError:host.textContent?.includes("Check the earlier wallet payment before locking more funds."),
   genericError:host.textContent?.includes("Arket couldn’t check this trade’s progress.")};
 }finally{await act(async()=>root.unmount());host.remove();}
}

export async function expiredOfferProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 const availability={state:()=>undefined,change:async()=>{}};
 const page={loaded:true,loading:false,error:""};
 const calls:string[]=[],rows=[];
 const actions:TradeRoomActions={...wallet,prepareMarketplace:async()=>{},tradeAction:async({action})=>{
   if(action!=="sync")calls.push(action);
   return {};
 }};
 const controls=()=>[...host.querySelectorAll("button")]
   .filter(button=>!button.disabled).map(button=>button.textContent)
   .filter(label=>["Pause offer","Resume offer","Close offer","Renew offer","Withdraw now"].includes(label!)).sort();
 try{
   for(const maker of ["buyer","seller"] as const)for(const scene of ["listed","paused"] as const)
   for(const scenario of ["loaded","retired"] as const)for(const expired of [false,true]){
     const {trade,state,actor}=labFixture({scene,maker,viewer:maker,scenario});
     const at=details(trade).publicUntil!*1000-(expired?0:1);
     await act(async()=>root.render(<OwnedOffers trades={[trade]} actorFor={()=>actor} availability={availability}
       at={at} onOpen={()=>{}} onClose={()=>{}} page={page} onMore={()=>{}}/>));
     const list=controls();
     await act(async()=>root.render(<TradeRoom trade={trade} ownActor={actor} state={state} at={at}
       wallet={actions} readRate={async()=>{calls.push("rate");return labRate("USD",at);}}
       onTrade={()=>{}} onActor={()=>{}} onWallet={()=>{}} onRecovery={()=>{}} chatRevision={0} receivedAt={0}
       availability={availability} offerReview={{trade,action:"renew"}}/>));
     rows.push({maker,scene,scenario,expired,list,room:controls(),calls:calls.splice(0)});
   }
   return rows;
 }finally{await act(async()=>root.unmount());host.remove();}
}

export async function offerAvailabilityProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 const fixture=labFixture({scene:"paused",maker:"seller",viewer:"seller"});
 const trade=fixture.trade,calls:OfferAction[]=[],retries:(string|undefined)[]=[];
 const pendingAvailability=[{id:trade.id,action:"pause" as const,revision:String(BigInt(trade.revision)-1n)}];
 const actions={tradeAction:async({action,retryRevision}:{trade:Trade;action:OfferAction;retryRevision?:string}):Promise<WalletReply>=>{
   calls.push(action);retries.push(retryRevision);
   if(calls.length===1)return {pendingAvailability};
   if(calls.length===3)throw new Error("Lost resume reply");
   return {trade};
 }};
 function Offer({retained}:{retained?:WalletReply["pendingAvailability"]}){
   const availability=useOfferAvailability(actions,()=>{},fixture.actor,retained);
   return <OfferAvailabilityControls trade={trade} availability={availability}
     offer={offerActions(trade,fixture.actor,{now:LAB_TIME,availability:availability.state(trade.id)})}/>;
 }
 const button=()=>host.querySelector("button")!;
 try{
   await act(async()=>root.render(<Offer/>));
   const before=button().textContent;
   await act(async()=>button().click());
   const after={label:button().textContent,status:host.querySelector('[role="status"]')?.textContent};
   await act(async()=>root.render(<Offer retained={pendingAvailability}/>));
   await act(async()=>button().click());
   const reconciled=button().textContent;
   await act(async()=>button().click());
   const unknown=button().textContent;
   await act(async()=>button().click());
   return {before,after,reconciled,unknown,calls,retainedRetry:retries[1]===pendingAvailability[0].revision,
     localRetry:retries[3]===trade.revision};
 }finally{await act(async()=>root.unmount());host.remove();}
}

// This drives the real React read owner at its authenticated worker boundary.
// No wallet, signer, provider, coordinator effect or alternate display store.
export async function marketReadProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 let market!:ReturnType<typeof useMarket>,hint!:(change:Change)=>void;
 const watches:{hint:(change:Change)=>void;state:(error?:Error)=>void}[]=[];
 const calls:{operation:string;bytes:number;id?:string;summary?:boolean}[]=[];
 let current:Trade,held:ReturnType<typeof deferred>|undefined,decodes=0,matchedNotices=0,account="",readFailure=false;
 let marketPage:Promise<unknown>|undefined,marketRows:Trade[]=[];
 let recipientRows:Trade[]|undefined;
 const nativeParse=JSON.parse;
 JSON.parse=((text:string,...args:unknown[])=>{if(text.startsWith('{"marketReadFixture":'))decodes++;return nativeParse(text,...args as []);}) as typeof JSON.parse;
 const original={service:wallet.service,tradeIDs:wallet.tradeIDs,watchMarket:wallet.watchMarket,tradeObserved:wallet.tradeObserved,tradeIdentity:wallet.tradeIdentity,authorizeTrade:wallet.authorizeTrade};
 wallet.tradeIDs=async()=>({tradeIDs:[]});wallet.tradeObserved=async trade=>{if(trade.state==="matched")matchedNotices++;return {};};
 wallet.tradeIdentity=async()=>({actor:"participant",chatPublicKey:"fixture"});wallet.authorizeTrade=async()=>"fixture";
 wallet.watchMarket=(_after,onChange,onState)=>{hint=onChange;watches.push({hint:onChange,state:onState});onState();return ()=>{};};
 wallet.service=async(operation,payload)=>{
  let result:unknown;
  if(operation==="challenge")result={nonce:"fixture",network:NETWORK,coordinator:COORDINATOR};
  else if(operation==="authenticate"){account=(payload as {public_key:string}).public_key;result={actor:account};}
  else if(operation==="snapshot"){
   const {listed,recent}=payload as {listed?:boolean;recent?:boolean};
   const {details,...summary}=current??{};
   // These two accounts exercise summary-only rows outside the recent set.
   // A recent snapshot can omit terms only for already supplied details.
   const summaryOnly=!recent&&["third","receipt"].includes(account);
   result=recipientRows?{trades:recent?recipientRows.slice(1):[],cursor:"0"}
     :listed?marketPage?await marketPage:{trades:marketRows,cursor:"0"}
     :{trades:account==="worker-retry"?[current]:summaryOnly?[summary]:[],cursor:"0"};
  }
  else if(operation==="trade"||operation==="listing"){if(readFailure)throw Error("Fixture refresh unavailable.");result=recipientRows?recipientRows.find(row=>row.id===(payload as {id:string}).id):held?await held.promise:current;if(recipientRows&&(payload as {summary?:boolean}).summary){const {details,...summary}=result as Trade;result=summary;}}
  else if(operation==="authorize")result={};
  else throw Error("Unexpected market read fixture operation: "+operation);
  const encoded=JSON.stringify(result);calls.push({operation,bytes:new TextEncoder().encode(encoded).length,...(operation==="trade"?payload as {id:string;summary?:boolean}:{})});
  return {protocol:"arket.service.v1",network:NETWORK,service:"f".repeat(64),id:crypto.randomUUID(),operation,digest:"",status:200,payload:encoded};
 };
 function Screen({actor}:{actor?:string}){market=useMarket(actor);return <p>{market.trades.map(t=>t.revision+":"+t.state).join(",")}</p>;}
 const show=async(actor:string)=>{await act(async()=>root.render(<Screen actor={actor}/>));await until(()=>market.ownReady&&!market.checking&&market.session?.actor===actor);};
 const trade=(maker_role:"buyer"|"seller",revision:string):Trade=>({id:"71000000-0000-4000-8000-000000000001",revision,state:"matched",maker_role,maker:"a".repeat(64),taker:"b".repeat(64),principal_sats:"100000",fiat_currency:"USD",fiat_minor:"10000",policy_id:POLICY,maker_bond_sats:"5000",taker_bond_sats:"5000",maker_fee_sats:"500",taker_fee_sats:"1000",fixture:true,details:JSON.stringify({marketReadFixture:true,locks:[],payload:"x".repeat(32000)})});
 const emit=async(revision:string,n=1)=>{await act(async()=>{for(let i=0;i<n;i++)hint({kind:"trade_changed",trade_id:current.id,revision});});};
 const flush=async()=>{for(let i=0;i<8;i++)await act(wait);};
 const reads=()=>calls.filter(call=>call.operation==="trade");
 const samples:unknown[]=[];
 try{
  // This fixture owns only the read hook: stop the client's eager inspection
  // and finish opening the real display store before driving React ticks.
  wallet.lock();await all("views");
  await show("first");
  for(const role of ["buyer","seller"] as const){
   current=trade(role,role==="buyer"?"3":"4");await act(async()=>market.upsert(current));
   const before=reads().length,parsed=decodes,notified=matchedNotices;await emit(current.revision,20);await flush();
   samples.push({fixture:"action before unchanged hints",makerRole:role,hints:20,detailReads:reads().length-before,returnedBytes:reads().slice(before).reduce((n,c)=>n+c.bytes,0),detailDecodes:decodes-parsed,workerMessages:matchedNotices-notified});
  }
  current=trade("seller","5");held=deferred();const entered=reads().length;
  await emit("5");await flush();
  // Count invocation separately: the service result is deliberately held.
  const old=trade("seller","5");current=trade("seller","6");await emit("6",20);
  const gate=held;held=undefined;gate.resolve(old);await until(()=>market.trades[0]?.revision==="6");
  samples.push({fixture:"newer hint during read",detailReads:reads().length-entered,finalRevision:market.trades[0]?.revision});
  current=trade("seller","7");held=deferred();const repeated=reads().length;
  await emit("7");await flush();await emit("7",20);
  const repeatedGate=held;held=undefined;repeatedGate.resolve(current);await flush();
  samples.push({fixture:"same hints during read",detailReads:reads().length-repeated,finalRevision:market.trades[0]?.revision});
  current=trade("seller","8");held=deferred();const actionRead=reads().length;
  await emit("8");await flush();current=trade("seller","9");await act(async()=>market.upsert(current));await emit("9",20);
  const actionGate=held;held=undefined;actionGate.resolve(trade("seller","8"));await flush();
  samples.push({fixture:"action supersedes held hint read",detailReads:reads().length-actionRead,finalRevision:market.trades[0]?.revision});
  const oldUpsert=market.upsert,oldSelect=market.select,oldRemember=market.rememberActor,oldWatch=watches.at(-1)!;
  await show("second");current=trade("buyer","1");await act(async()=>{oldUpsert(trade("seller","99"));oldSelect(trade("seller","99"));oldRemember(current.id,"old-account-persona");oldWatch.hint({kind:"trade_changed",trade_id:current.id,revision:"99"});});
  const accountRead=reads().length;await emit("1");await until(()=>market.trades[0]?.revision==="1");
  samples.push({fixture:"account replacement",detailReads:reads().length-accountRead,finalRevision:market.trades[0]?.revision,staleSelection:market.selected?.revision==="99",stalePersona:market.ownActor(current)==="old-account-persona"});
  // A summary at the same revision cannot fulfill a full-detail hint.
  current=trade("buyer","1");await show("third");const summaryRead=reads().length;await emit("1");await flush();
  samples.push({fixture:"summary requires detail",detailReads:reads().length-summaryRead,hasDetails:!!market.trades[0]?.details});
  const reconnectBefore=reads().length;
  await act(async()=>market.reconnect());await until(()=>market.ownReady);await flush();await emit("1",20);await flush();
  samples.push({fixture:"same account reconnect",detailReads:reads().length-reconnectBefore,finalRevision:market.trades[0]?.revision});
  current={...trade("buyer","2"),state:"listed"};await act(async()=>market.upsert(current));
  const listingBefore=calls.filter(call=>call.operation==="listing").length;
  await act(async()=>{for(let i=0;i<20;i++)hint({kind:"listing_changed",trade_id:current.id,revision:"2"});});await flush();
  samples.push({fixture:"publication reply before listing hints",listingReads:calls.filter(call=>call.operation==="listing").length-listingBefore,listed:market.listings.some(t=>t.id===current.id)});
  // A pending old-account read cannot publish after replacement, even if its
  // revision is greater than the new account's complete result for the same ID.
  current=trade("seller","3");held=deferred();await emit("3");await flush();const late=held;held=undefined;
  await show("fourth");current=trade("buyer","1");await act(async()=>market.upsert(current));late.resolve(trade("seller","99"));await flush();
  samples.push({fixture:"old account read completes late",finalRevision:market.trades[0]?.revision});
  current={...trade("buyer","1"),state:"completed"};await show("receipt");held=deferred();
  await act(async()=>market.select(market.history[0]!));await until(()=>market.openingTrade===current.id);
  const complete={...current,revision:"2"};await act(async()=>market.upsert(complete));
  samples.push({fixture:"action completes while receipt read is held",opening:!!market.openingTrade,revision:market.selected?.revision,hasDetails:!!market.selected?.details});
  const receiptGate=held;held=undefined;receiptGate.resolve(current);await flush();
  const lockedUpsert=market.upsert;
  await act(async()=>root.render(<Screen/>));await show("receipt");
  await act(async()=>lockedUpsert({...current,revision:"99"}));await flush();
  samples.push({fixture:"lock and reopen same account",revision:market.history[0]?.revision});
  readFailure=true;await emit("2");await until(()=>market.privateError==="Fixture refresh unavailable.");readFailure=false;
  const afterFailure=reads().length;await act(async()=>market.upsert({...current,revision:"2"}));await emit("2");await flush();
  samples.push({fixture:"complete reply supersedes failed refresh",errorCleared:!market.error,detailReads:reads().length-afterFailure});
  let notices=0,retained=false;
  wallet.tradeObserved=async()=>{if(++notices===1)throw Error("Fixture notification rejected.");retained=true;return {};};
  current={...trade("buyer","40"),state:"resolved"};await show("worker-retry");
  const beforeRetry=reads().length;
  await emit("40",20);await act(async()=>market.upsert(current));
  await act(async()=>market.reconnect());await until(()=>market.ownReady);await flush();
  const retired=market.upsert,beforeRetired=notices;await show("other-worker");
  await act(async()=>retired({...current,revision:"41"}));await flush();
  samples.push({fixture:"rejected worker notification",retried:notices>1,retained,detailReads:reads().length-beforeRetry,staleNotifications:notices-beforeRetired});
  let completedNotices=0,notificationBytes=0;
  wallet.tradeObserved=async value=>{completedNotices++;notificationBytes+=new TextEncoder().encode(JSON.stringify(value)).length;return {};};
  current={...trade("buyer","50"),state:"completed"};await show("completed-cost");await act(async()=>market.upsert(current));await flush();
  completedNotices=0;notificationBytes=0;const completedReads=reads().length;
  for(let i=0;i<20;i++){await emit("50");await flush();}
  await act(async()=>market.upsert(current));await act(async()=>market.reconnect());await until(()=>market.ownReady);await flush();
  samples.push({fixture:"accepted completed hints",hints:20,workerMessages:completedNotices,workerJSONBytes:notificationBytes,detailReads:reads().length-completedReads});
  current={...current,revision:"51"};await act(async()=>market.upsert(current));await flush();
  samples.push({fixture:"newer completed observation",workerMessages:completedNotices});
  let rejectOld!:(error:Error)=>void,pendingNotices=0;
  wallet.tradeObserved=value=>{pendingNotices++;return value.revision==="52"?new Promise((_,reject)=>{rejectOld=reject;}):Promise.resolve({});};
  current={...current,revision:"52"};await act(async()=>market.upsert(current));await emit("52",20);await flush();
  current={...current,revision:"53"};await act(async()=>market.upsert(current));await flush();
  await show("accepted-replacement");await act(async()=>market.upsert(current));await flush();
  rejectOld(Error("Fixture old account notification rejected."));await flush();await emit("53",20);await flush();
  samples.push({fixture:"pending notifications and account replacement",workerMessages:pendingNotices,latestRevision:market.history[0]?.revision});
  current={...trade("buyer","60"),state:"listed",taker:undefined};
  const listed=current,publicRow={...listed,details:undefined,listing_display:{methods:["cash-deposit"]}};
  marketRows=[publicRow];await show("availability");await act(async()=>market.upsert(current));
  // A second observer with no transport can see only the saved public book.
  const reopenOffline=async()=>{
   const offline=createRoot(document.createElement("div"));
   let view!:ReturnType<typeof useMarket>;
   function Reopened(){view=useMarket("offline",undefined,false,false,false);return null;}
   try{
    await act(async()=>offline.render(<Reopened/>));
    const row=view.listings.find(t=>t.id===listed.id);
    return {revision:row?.revision??null,available:view.listingAvailable(listed.id),details:!!row?.details};
   }finally{await act(async()=>offline.unmount());}
  };
  const beforePause=await reopenOffline();
  let pageReply!:(value:unknown)=>void;marketPage=new Promise(resolve=>{pageReply=resolve;});
  await act(async()=>market.reconnect());await flush();
  current={...listed,state:"paused",revision:"61"};await act(async()=>market.upsert(current));
  pageReply({trades:[publicRow],cursor:"0",next:listed.id});marketPage=undefined;await until(()=>market.ownReady);await flush();
  // The old action receipt, a delayed page and replayed hints all carry less
  // authority than the current tombstone. Reconnection retains it too.
  await act(async()=>market.upsert(listed));await act(async()=>hint({kind:"listing_changed",trade_id:listed.id,revision:"60"}));await flush();
  await act(async()=>market.more("market"));await flush();
  const afterPage=market.listings.some(value=>value.id===listed.id);
  await act(async()=>market.reconnect());await until(()=>market.ownReady);await flush();
  samples.push({fixture:"paused listing resists delayed pages and receipts",afterPage,afterReconnect:market.listings.some(value=>value.id===listed.id),available:market.listingAvailable(listed.id),revision:market.trades[0]?.revision});
  samples.push({fixture:"offline reopen across delayed snapshots",beforePause,afterPause:await reopenOffline()});
  current={...listed,revision:"62"};await act(async()=>market.upsert(current));await flush();
  samples.push({fixture:"resume restores the same listing",listed:market.listings.some(value=>value.id===listed.id),revision:market.listings[0]?.revision});
  const removalReads=calls.filter(c=>c.operation==="listing").length;
  await act(async()=>hint({kind:"listing_removed",trade_id:current.id,revision:"63"}));await flush();
  samples.push({fixture:"public removal",listed:market.listings.some(t=>t.id===current.id),listingReads:calls.filter(c=>c.operation==="listing").length-removalReads});
  const offerPage=Array.from({length:50},(_,index)=>({...current,id:`page-offer-${String(index).padStart(2,"0")}`}));
  const compare=String.prototype.localeCompare;let comparisons=0;
  marketRows=[];marketPage=Promise.resolve({trades:[],cursor:"0",next:undefined});
  await show("offer-page");
  marketPage=Promise.resolve({trades:offerPage,cursor:"0",next:undefined});
  String.prototype.localeCompare=function(this:string,...args:Parameters<typeof compare>){
   if(this.startsWith("page-offer-")&&args[0].startsWith("page-offer-"))comparisons++;
   return compare.apply(this,args);
  };
  const readMembership=wallet.tradeIDs;
  let releaseMembership!:()=>void;
  const membershipHeld=new Promise<void>(resolve=>{releaseMembership=resolve;});
  wallet.tradeIDs=async()=>{await membershipHeld;return readMembership();};
  try{
   await act(async()=>market.reconnect());
   await until(()=>market.listings.length===50);
   samples.push({fixture:"offer results while private membership is held",loaded:market.pages.market.loaded,privateReady:market.ownReady});
   releaseMembership();await until(()=>market.ownReady&&!market.checking);await flush();
  }finally{releaseMembership();wallet.tradeIDs=readMembership;String.prototype.localeCompare=compare;}
  samples.push({fixture:"50 row offer snapshot",comparisons,offers:market.listings.length});
  marketPage=undefined;
  await act(async()=>market.select(offerPage[0]));
  let replacePage!:(value:unknown)=>void;
  marketPage=new Promise(resolve=>{replacePage=resolve;});
  await act(async()=>market.reconnect());await until(()=>market.ownReady);await flush();
  samples.push({fixture:"private trades ready while public refresh is held",loaded:market.pages.market.loaded,offers:market.listings.length,privateReady:market.ownReady});
  const newer={...offerPage[1],revision:"63"},fresh={...newer,id:"published-during-snapshot"};
  await act(async()=>{market.upsert(newer);market.upsert(fresh);});
  const redacted={...offerPage[0],details:"{\"minimumFiat\":\"10000\"}"};
  replacePage({trades:[redacted,offerPage[1]],cursor:"0"});marketPage=undefined;
  await until(()=>market.ownReady&&!market.checking);await flush();
  samples.push({fixture:"initial listing page preserves newer rows and selected details",
   updated:market.listings.find(row=>row.id===newer.id)?.revision,
   fresh:market.listings.some(row=>row.id===fresh.id),full:market.selected?.details===offerPage[0].details});
  current={...trade("seller","70"),id:crypto.randomUUID(),state:"resolved",recipient_recovery:{generation:"fixture-generation",recipients:{participant:["c".repeat(64)]}}};
  recipientRows=[current,...Array.from({length:10},()=>({...current,id:crypto.randomUUID(),recipient_recovery:{generation:"fixture-generation",recipients:{}}}))];
  // This trade closed while the wallet was away. A stale active badge
  // must not suppress discovery after ten newer completions.
  await rememberTrades(recipientRows.map(({id,revision,state})=>id===current.id
    ?{id,revision:"69",state:"disputed"}:{id,revision,state}));
  let pendingOwned=false;
  wallet.tradeIDs=async()=>({tradeIDs:recipientRows!.map(row=>row.id),pendingTradeIDs:pendingOwned?[current.id]:[]});
  let saved=false,recipientNotices=0;
  wallet.tradeObserved=async row=>{
   if(row.id!==current.id)return {};
   if(!row.details)return {recipientRecoveryRequired:!saved};
   recipientNotices++;saved=true;return {};
  };
  const oldReads=()=>calls.filter(row=>row.operation==="trade"&&row.id===current.id);
  let offset=oldReads().length;
  await show("older-recipient");await until(()=>!market.checking);await flush();
  samples.push({fixture:"older recipient outside recent and outgoing work",summaryReads:oldReads().slice(offset).filter(row=>row.summary).length,detailReads:oldReads().slice(offset).filter(row=>!row.summary).length,workerMessages:recipientNotices,saved});
  offset=oldReads().length;recipientNotices=0;await emit("70",20);await flush();
  samples.push({fixture:"unchanged older recipient hints",reads:oldReads().length-offset,workerMessages:recipientNotices});
  await act(async()=>root.render(null));await show("older-recipient");await until(()=>!market.checking);await flush();
  samples.push({fixture:"older recipient remount uses durable admission",summaryReads:oldReads().slice(offset).filter(row=>row.summary).length,detailReads:oldReads().slice(offset).filter(row=>!row.summary).length,workerMessages:recipientNotices});
  pendingOwned=true;offset=oldReads().length;recipientNotices=0;
  await act(async()=>market.reconnect());await until(()=>market.ownReady&&!market.checking);await flush();
  samples.push({fixture:"recipient summary cannot hide other pending work",detailReads:oldReads().slice(offset).filter(row=>!row.summary).length,workerMessages:recipientNotices});
  pendingOwned=false;let missingReply=true;
  wallet.tradeObserved=async row=>row.id===current.id&&!row.details?(missingReply?(missingReply=false,{}):{recipientRecoveryRequired:false}):{};
  await act(async()=>root.render(null));offset=oldReads().length;
  await show("older-missing-reply");await until(()=>!!market.error);
  await emit("70");await until(()=>!market.error);await flush();
  samples.push({fixture:"missing recipient check remains retryable",summaryReads:oldReads().slice(offset).filter(row=>row.summary).length,detailReads:oldReads().slice(offset).filter(row=>!row.summary).length,errorCleared:!market.error});
  const checked:string[]=[];
  wallet.tradeObserved=async row=>{
   if(row.id===current.id)checked.push(row.revision);
   return {recipientRecoveryRequired:false};
  };
  offset=oldReads().length;
  await emit("71",20);await until(()=>oldReads().length>offset);
  // The first summary still says 70. No second trade_changed arrives.
  recipientRows[0]={...current,revision:"71"};
  await until(()=>checked.includes("71")&&!market.privateError);await flush();
  samples.push({fixture:"recipient catches up without another change",summaryReads:oldReads().slice(offset).filter(row=>row.summary).length,
   detailReads:oldReads().slice(offset).filter(row=>!row.summary).length,checked});
  recipientRows[0]=current;
  await act(async()=>root.render(null));offset=oldReads().length;recipientNotices=0;
  let checkingRecipient=false,releaseRecipient!:()=>void;
  const recipientGate=new Promise<void>(resolve=>{releaseRecipient=resolve;});
  wallet.tradeObserved=async row=>{
   if(row.id!==current.id)return {recipientRecoveryRequired:false};
   if(row.details){recipientNotices++;return {};}
   checkingRecipient=true;
   await recipientGate;
   return {recipientRecoveryRequired:true};
  };
  try{
   await act(async()=>root.render(<Screen actor="older-overlapping-details"/>));
   await until(()=>checkingRecipient);
   await act(async()=>market.upsert(current));
   releaseRecipient();await until(()=>!market.checking);await flush();
   samples.push({fixture:"full reply during recipient recovery check",detailReads:oldReads().slice(offset).filter(row=>!row.summary).length,workerMessages:recipientNotices});
  }finally{releaseRecipient();}
  await act(async()=>root.render(null));
  recipientRows=undefined;marketPage=undefined;marketRows=[publicRow];
  wallet.tradeIDs=async()=>({tradeIDs:[]});
  function Viewer(){
    const view=useMarket("public-viewer",undefined,true);
    return <button data-offers={view.listings.length} data-open={!!view.selected?.details} onClick={()=>view.select(view.listings[0])}/>;
  }
  const watchOffset=watches.length;
  await act(async()=>root.render(Array.from({length:100},(_,i)=><Viewer key={i}/>)));
  await until(()=>watches.length===watchOffset+100&&host.querySelectorAll('[data-offers="1"]').length===100);
  const beforeRemoval=calls.filter(c=>c.operation==="listing").length;
  await act(async()=>{for(const w of watches.slice(watchOffset))w.hint({kind:"listing_removed",trade_id:listed.id,revision:"61"});});
  await flush();
  samples.push({fixture:"public market viewers",removed:host.querySelectorAll('[data-offers="0"]').length,listingReads:calls.filter(c=>c.operation==="listing").length-beforeRemoval});
  current={...listed,revision:"62"};
  const summary={...current,details:undefined,listing_display:{methods:["cash-deposit"]}};
  const beforePublish=calls.length,started=performance.now();
  await act(async()=>{for(const w of watches.slice(watchOffset))w.hint({kind:"listing_changed",trade_id:listed.id,revision:"62",listing:summary});});
  await until(()=>host.querySelectorAll('[data-offers="1"]').length===100);
  const publicReads=calls.slice(beforePublish).filter(c=>c.operation==="listing");
  console.info("Listing publication",publicReads.length,"reads",Math.round(performance.now()-started),"ms");
  samples.push({fixture:"public market publication",listingReads:publicReads.length});
  await act(async()=>host.querySelector("button")!.click());
  await until(()=>!!host.querySelector('[data-open="true"]'));
  samples.push({fixture:"open public listing",listingReads:calls.slice(beforePublish).filter(c=>c.operation==="listing").length});
  return samples;
 }catch(error){throw new Error(String(error)+JSON.stringify({samples,screen:host.textContent,error:market.error,account,calls:calls.slice(-5)}));}
 finally{held?.resolve(current!);await act(async()=>root.unmount());host.remove();Object.assign(wallet,original);JSON.parse=nativeParse;}
}

export async function marketReadWarningProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 wallet.lock();
 const host=document.body.appendChild(document.createElement("div")),root=createRoot(host);
 const detail=labFixture({scene:"matched",maker:"seller",viewer:"buyer"}).trade;
 const offer={...labFixture({scene:"listed",maker:"seller",viewer:"buyer"}).trade,id:crypto.randomUUID()};
 const summary={...offer,details:undefined,listing_display:{methods:["cash-deposit"]}};
 const other=crypto.randomUUID();
 let market!:ReturnType<typeof useMarket>,hint!:(change:Change)=>void;
 let detailFails=true,openingFails=true,staleListing=false,omitSelected=false;
 const original={service:wallet.service,tradeIDs:wallet.tradeIDs,watchMarket:wallet.watchMarket,
   tradeObserved:wallet.tradeObserved,cacheTrades:wallet.cacheTrades,authorizeTrade:wallet.authorizeTrade};
 wallet.tradeIDs=async()=>({tradeIDs:[]});
 wallet.tradeObserved=async()=>({});
 wallet.cacheTrades=async()=>{};
 wallet.authorizeTrade=async()=>detail.taker!;
 wallet.watchMarket=(_after,change,state)=>{hint=change;state();return ()=>{};};
 wallet.service=async(operation,payload)=>{
   let result:unknown={},status=200;
   if(operation==="authenticate")result={actor:(payload as {public_key:string}).public_key};
   if(operation==="snapshot")result={trades:(payload as {listed?:boolean}).listed&&!omitSelected?[summary]:[],cursor:"0"};
   if(operation==="trade"){
     if(detailFails){status=403;result={message:"Saved trade unavailable"};}
     else result=detail;
   }
   if(operation==="listing"){
     if((payload as {id:string}).id===other){
       if(staleListing)result={...offer,id:other,revision:"3"};
       else {status=403;result={message:"Listing unavailable"};}
     }
     else if(omitSelected){status=403;result={message:"Listing unavailable"};}
     else if(openingFails){status=403;result={message:"Offer terms unavailable"};}
     else result=offer;
   }
   return {protocol:"arket.service.v1",network:NETWORK,service:"",id:"",operation,digest:"",status,payload:JSON.stringify(result)};
 };
 function Screen({open,actor}:{open:boolean;actor:string}){
   market=useMarket(actor,undefined,open);
   return null;
 }
 const render=async(open:boolean,actor="first")=>{
   await act(async()=>root.render(<Screen open={open} actor={actor}/>));
   await until(()=>market.connected&&market.ownReady&&!market.checking&&market.session?.actor===actor);
 };
 const warnings=()=>({offers:market.publicError,saved:market.privateError,any:!!market.error});
 const refreshDetail=()=>hint({kind:"trade_changed",trade_id:detail.id,revision:detail.revision});
 const refreshListing=()=>hint({kind:"listing_changed",trade_id:other,revision:"4"});
 try{
   await render(false);
   await act(async()=>{refreshListing();refreshDetail();});
   const both=warnings();
   detailFails=false;
   await act(async()=>refreshDetail());
   await until(()=>market.activityTrades.some(row=>row.id===detail.id));
   const afterDetail=warnings();
   await act(async()=>market.select(summary));
   await render(true);
   const opening=warnings();
   await render(false);
   const afterClose=warnings();
   staleListing=true;
   await act(async()=>refreshListing());
   const stale={...warnings(),published:market.listingAvailable(other)};
   staleListing=false;
   await act(async()=>hint({kind:"listing_removed",trade_id:other,revision:"4"}));
   const afterRemoval=warnings();
   openingFails=false;
   await render(true);
   await until(()=>!!market.selected?.details);
   const reopened=warnings();
   // A reconnect can omit the selected offer from its first page. The
   // subsequent removal must retire even a non-retrying failed check.
   omitSelected=true;
   await act(async()=>market.reconnect());
   await until(()=>!!market.publicError&&!market.checking);
   const reconnect=warnings();
   await act(async()=>hint({kind:"listing_removed",trade_id:offer.id,revision:String(BigInt(offer.revision)+1n)}));
   const removedAfterReconnect={...warnings(),available:market.listingAvailable(offer.id)};
   await act(async()=>hint({kind:"listing_changed",trade_id:other,revision:"5"}));
   const beforeSwitch=warnings();
   await render(false,"second");
   return {both,afterDetail,opening,afterClose,stale,afterRemoval,reopened,reconnect,removedAfterReconnect,beforeSwitch,afterSwitch:warnings()};
 }finally{await act(async()=>root.unmount());host.remove();Object.assign(wallet,original);}
}

// Recent trades are authenticated by account, so one can reappear even when
// the active pass couldn't authorize its persona.
export async function personaGrantProbe(withHistory:boolean){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 wallet.lock();
 const host=document.body.appendChild(document.createElement("div")),root=createRoot(host);
 const {trade,actor}=labFixture({scene:"buyer-funded",maker:"buyer",viewer:"buyer"});
 const active={...trade,id:crypto.randomUUID(),revision:"7"};
 const closed={...trade,id:crypto.randomUUID(),state:"completed" as const,details:undefined};
 const ids=withHistory?[active.id,closed.id]:[active.id];
 const attempts=new Map<string,number>(),heads:string[]=[];
 let market!:ReturnType<typeof useMarket>;
 const original={service:wallet.service,tradeIDs:wallet.tradeIDs,watchMarket:wallet.watchMarket,
   tradeObserved:wallet.tradeObserved,cacheTrades:wallet.cacheTrades,authorizeTrade:wallet.authorizeTrade,tradeUpdateRead:wallet.tradeUpdateRead};
 wallet.tradeIDs=async()=>({tradeIDs:ids,pendingTradeIDs:ids});
 wallet.authorizeTrade=async id=>{
   const count=(attempts.get(id)??0)+1;
   attempts.set(id,count);
   if(count===1)throw Error("Trade access is unavailable. Unlock or reconnect to retry.");
   return actor;
 };
 wallet.tradeObserved=async()=>({});wallet.cacheTrades=async()=>{};
 wallet.tradeUpdateRead=async()=>({baseline:"0",trades:{}});
 wallet.watchMarket=(_after,_change,state)=>{state();return ()=>{};};
 wallet.service=async(operation,payload)=>{
   let result:unknown;
   if(operation==="authenticate")result={actor};
   else if(operation==="snapshot"){
     const request=payload as {recent?:boolean;history?:boolean};
     result={trades:request.recent?[active]:request.history&&attempts.get(closed.id)===2?[closed]:[],cursor:"0"};
   }else if(operation==="changes"){
     heads.push(...(payload as {heads:string[]}).heads);
     result={updates:[]};
   }else throw Error("Unexpected persona probe operation "+operation);
   return {protocol:"arket.service.v1",network:NETWORK,service:"",id:"",operation,digest:"",status:200,payload:JSON.stringify(result)};
 };
 function Screen(){market=useMarket(actor,0,false,true);return null;}
 try{
   await act(async()=>root.render(<Screen/>));
   await until(()=>market.ownReady&&!market.checking);
   const recent={warning:!!market.privateError,owner:market.ownActor(active)===actor,revision:market.trades[0]?.revision};
   if(withHistory)await act(async()=>{await market.more("history");});
   await act(wait);
   return {recent,attempts:ids.map(id=>attempts.get(id)),heads:ids.map(id=>heads.filter(value=>value===id).length),
     history:market.history.length,warning:market.privateError};
 }finally{await act(async()=>root.unmount());host.remove();Object.assign(wallet,original);}
}

// Drive the real observer across both private snapshot limits. Authorization
// starts over on each connection, as it does for a new worker session.
export async function reconnectPageProbe(count:number,payloadBytes:number){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 wallet.lock();
 const host=document.body.appendChild(document.createElement("div")),root=createRoot(host);
 const {trade,actor}=labFixture({scene:"buyer-funded",maker:"buyer",viewer:"buyer"});
 const rows:Trade[]=Array.from({length:count},(_,index)=>({...trade,
   id:"71000000-0000-4000-8000-"+String(count*100+index).padStart(12,"0"),revision:"7",
   details:JSON.stringify({locks:[],payload:"x".repeat(payloadBytes)})}));
 const sizes=rows.map(row=>new TextEncoder().encode(JSON.stringify(row)).length);
 const last=rows.at(-1)!;
 const granted=new Set<string>(),calls:string[]=[];
 let market!:ReturnType<typeof useMarket>;
 const original={service:wallet.service,tradeIDs:wallet.tradeIDs,watchMarket:wallet.watchMarket,
   tradeObserved:wallet.tradeObserved,cacheTrades:wallet.cacheTrades,authorizeTrade:wallet.authorizeTrade};
 wallet.tradeIDs=async()=>({tradeIDs:rows.map(row=>row.id)});
 wallet.authorizeTrade=async id=>{granted.add(id);return actor;};
 wallet.tradeObserved=async()=>({});wallet.cacheTrades=async()=>{};
 wallet.watchMarket=(_after,_change,state)=>{state();return ()=>{};};
 wallet.service=async(operation,payload)=>{
   let result:unknown;
   if(operation==="authenticate"){granted.clear();result={actor};}
   else if(operation==="snapshot"){
     const p=payload as {listed?:boolean;recent?:boolean;after?:string;known?:Record<string,string>};
     const page:Trade[]=[];
     let bytes=0,next:string|undefined;
     if(p.recent){
       for(const row of rows.slice(0,10))page.push(p.known?.[row.id]===row.revision?{...row,details:undefined}:row);
     }else if(!p.listed){
       for(const [i,row] of rows.entries()){
         if(!granted.has(row.id)||row.state==="completed"||p.after&&row.id<=p.after)continue;
         bytes+=sizes[i];
         if(page.length===50||bytes>4*1024*1024&&page.length){next=page.at(-1)!.id;break;}
         page.push(row);
       }
     }
     result={trades:page,next,cursor:"0"};
   }else if(operation==="trade"){
     const {id,summary}=payload as {id:string;summary?:boolean};
     const row=rows.find(value=>value.id===id)!;
     calls.push(summary?"summary":id===last.id?row.revision:"other");
     result=summary?{...row,details:undefined}:row;
   }else throw Error("Unexpected reconnect operation "+operation);
   return {protocol:"arket.service.v1",network:NETWORK,service:"",id:"",operation,digest:"",status:200,payload:JSON.stringify(result)};
 };
 function Screen(){market=useMarket(actor);return null;}
 const settled=()=>until(()=>market.ownReady&&!market.checking);
 const reconnect=async()=>{calls.length=0;await act(async()=>market.reconnect());await settled();};
 try{
   await rememberTrades(rows);
   await act(async()=>root.render(<Screen/>));await settled();
   const boundary=rows.findIndex(row=>row.id===market.pages.active.next)+1;
   if(boundary)await act(async()=>{await market.more("active");});
   await act(async()=>market.select(last));
   await reconnect();
   await act(()=>new Promise<void>(resolve=>setTimeout(resolve,600)));
   const unchanged={active:market.trades.length,reads:[...calls],error:market.error};
   rows[count-1]={...last,state:"completed",revision:"8"};
   await reconnect();
   return {boundary,unchanged,completed:{active:market.trades.length,history:market.history.length,
     selected:market.selected?.state,reads:[...calls],error:market.error}};
 }finally{await act(async()=>root.unmount());host.remove();Object.assign(wallet,original);}
}

// A closed trade can disappear from the active snapshot before a cached
// room has been corrected by the bounded, authenticated recent snapshot.
export async function cachedTradeCorrectionProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const host=document.body.appendChild(document.createElement("div")),root=createRoot(host);
 const {trade,actor}=labFixture({scene:"funded",maker:"buyer",viewer:"buyer"});
 const cached:Trade={...trade,id:crypto.randomUUID(),revision:"5"};
 const completed:Trade={...cached,state:"completed",details:JSON.stringify({...details(cached),completed:true})};
 const recent=deferred(),notices:string[]=[],saved:string[]=[];
 let market!:ReturnType<typeof useMarket>,hint!:(change:Change)=>void,reads=0;
 const original={service:wallet.service,tradeIDs:wallet.tradeIDs,watchMarket:wallet.watchMarket,tradeObserved:wallet.tradeObserved,cacheTrades:wallet.cacheTrades,authorizeTrade:wallet.authorizeTrade};
 wallet.tradeIDs=async display=>{
   display?.({cachedTrades:[cached],cachedActors:{[cached.id]:actor}});
   return {tradeIDs:[cached.id]};
 };
 wallet.authorizeTrade=async()=>actor;
 wallet.tradeObserved=async row=>{notices.push(row.state);return {};};
 wallet.cacheTrades=async rows=>{saved.push(...rows.map(row=>row.state));};
 wallet.watchMarket=(_after,change,status)=>{hint=change;status();return ()=>{};};
 wallet.service=async(operation,payload)=>{
   let result:unknown;
   if(operation==="authenticate")result={actor};
   else if(operation==="snapshot"){
     const request=payload as {recent?:boolean;history?:boolean};
     const stale={...cached,details:undefined};
     result={trades:request.recent?[await recent.promise]:request.history?[stale]:[],cursor:"0"};
   }else if(operation==="trade"){reads++;result=completed;}
   else throw Error("Unexpected private projection operation "+operation);
   return {protocol:"arket.service.v1",network:NETWORK,service:"",id:"",operation,digest:"",status:200,payload:JSON.stringify(result)};
 };
 function Screen(){market=useMarket(actor);return null;}
 try{
   wallet.lock();await all("views");
   await act(async()=>root.render(<Screen/>));
   await until(()=>market.ownReady&&!!market.selected);
   const before={room:market.selected?.state,confirmed:market.selectedConfirmed};
   recent.resolve(completed);
   await until(()=>!market.checking);
   const corrected=market.selected?.state;
   await act(async()=>hint({kind:"trade_changed",trade_id:cached.id,revision:cached.revision}));
   await act(async()=>market.more("history"));
   await act(async()=>market.select(cached));
   const view=(await all<Trade>("views")).find(row=>row.id===cached.id);
   return {before,corrected,room:market.selected?.state,details:market.selected?.details===completed.details,received:market.selectedReceivedAt>0,
     confirmed:market.selectedConfirmed,history:market.history.map(row=>row.state),active:market.trades.length,
     view:view?.state,reads,notices,saved};
 }finally{recent.resolve(completed);await act(async()=>root.unmount());host.remove();Object.assign(wallet,original);}
}

// Cursor callbacks arrive separately from worker transcript replies. Render
// the actual room and retain its component when hiding it, as the app does.
export async function chatReadProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 const {trade,state,actor}=labFixture({scene:"funded",maker:"buyer",viewer:"seller"});
 const original={service:wallet.service,tradeIDs:wallet.tradeIDs,watchMarket:wallet.watchMarket,tradeObserved:wallet.tradeObserved,authorizeTrade:wallet.authorizeTrade};
 let market!:ReturnType<typeof useMarket>,hint!:(change:Change)=>void,status!:(error?:Error)=>void;
 let renewed=false;
 let reads=0;const messages=[{id:"first",actor:trade.maker,text:"First message",pending:false}];
 let hold:Promise<void>|undefined;
 let resume=()=>{};
 wallet.tradeIDs=async()=>({tradeIDs:[trade.id]});wallet.tradeObserved=async()=>({});wallet.authorizeTrade=async()=>actor;
 wallet.watchMarket=(_after,onChange,onState)=>{hint=onChange;status=onState;onState();return ()=>{};};
 wallet.service=async(operation,payload)=>{
  const result=operation==="authenticate"?{actor}:operation==="snapshot"?{trades:(payload as {listed?:boolean;recent?:boolean}).listed||(payload as {recent?:boolean}).recent?[]:[trade],cursor:"0"}:trade;
  return {protocol:"arket.service.v1",network:NETWORK,service:"f".repeat(64),id:crypto.randomUUID(),operation,digest:"",status:200,payload:JSON.stringify(result)};
 };
 const actions:TradeRoomActions={
  ...wallet,tradeAction:async()=>({}),markChatRead:async()=>({}),
  tradeChat:async(_trade,after)=>{
   if(reads>0&&!after)throw new Error("Expected an incremental chat read");
   reads++;const snapshot=messages.slice(after?messages.findIndex(m=>m.id===after)+1:0);await hold;return {messages:snapshot};
  },
 };
 function Screen({visible}:{visible:boolean}){
  market=useMarket(actor,undefined,visible);
  const selected=market.selected;
  const current=selected&&renewed?{...selected,details:JSON.stringify({...JSON.parse(selected.details!),locks:JSON.parse(selected.details!).locks.map((lock:{txid:string})=>({...lock,txid:"ab".repeat(32)}))})}:selected;
  return current&&<div hidden={!visible}><TradeRoom trade={current} ownActor={actor} state={state}
   wallet={actions} readRate={async()=>labRate()} onTrade={market.upsert} onActor={()=>{}} onWallet={()=>{}} onRecovery={()=>{}}
   chatRevision={market.chatRevision} visible={visible} receivedAt={0} at={LAB_TIME}
   availability={{state:()=>undefined,change:async()=>{}}}/></div>;
 }
 const screen=(visible:boolean)=>act(async()=>root.render(<Screen visible={visible}/>));
 const flush=async()=>{for(let i=0;i<6;i++)await act(wait);};
 const event=async(id:string,action?:string)=>{
  await act(async()=>hint({kind:"chat_changed",trade_id:id,revision:trade.revision,
   update:action?{action,trade_id:id,seq:"15",source:"platform",viewer_role:"seller",state:trade.state,occurred_at:new Date().toISOString()}:undefined}));
  await act(async()=>status());await flush();
 };
 try{
  wallet.lock();await all("views");await screen(true);await until(()=>market.ownReady&&host.textContent!.includes("First message"));await flush();
  let before=reads;
  for(let i=0;i<4;i++){await event("other-trade");await act(async()=>status());await flush();}
  const unrelated=reads-before;
  before=reads;
  await event(trade.id,"case_reply");
  await event(trade.id,"escrow_follow_up");
  const otherThreads=reads-before;
  await screen(false);await flush();before=reads;
  messages.push({id:"second",actor:trade.maker,text:"Arrived while hidden",pending:false});
  await event(trade.id);
  const hidden=reads-before;before=reads;
  await screen(true);await flush();
  const reopened={reads:reads-before,latest:host.textContent!.includes("Arrived while hidden")};
  before=reads;
  await act(async()=>status(new Error("Fixture cursor gap.")));await flush();
  messages.push({id:"third",actor:trade.maker,text:"Arrived during the gap",pending:false});
  await act(async()=>status());await flush();await act(async()=>status());await flush();
  const gap={reads:reads-before,latest:host.textContent!.includes("Arrived during the gap")};
  before=reads;hold=new Promise(resolve=>{resume=resolve;});
  await event(trade.id);await until(()=>reads>before);
  messages.push({id:"fourth",actor:trade.maker,text:"Arrived during the held read",pending:false});
  await event(trade.id);await event(trade.id);
  const whileHeld=reads-before;
  hold=undefined;resume();await until(()=>host.textContent!.includes("Arrived during the held read"));await flush();
  const afterHeld=reads-before;
  hold=new Promise(resolve=>{resume=resolve;});
  renewed=true;await screen(true);await flush();
  const keptHistory=host.textContent!.includes("First message")&&host.textContent!.includes("Arrived during the held read");
  hold=undefined;resume();await flush();
  return {unrelated,otherThreads,hidden,reopened,gap,whileHeld,afterHeld,keptHistory};
 }finally{resume();await act(async()=>root.unmount());host.remove();Object.assign(wallet,original);}
}

export async function staleMakerProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 wallet.lock();
 const base=labFixture({scene:"buyer-funded",maker:"buyer",viewer:"buyer"}).trade;
 const listed:Trade={...base,state:"listed",revision:"3",event_seq:"12"};
 const matched:Trade={...base,state:"matched",revision:"4",event_seq:"15"};
 const recent=deferred(),detail=deferred();
 let reads=0,market!:ReturnType<typeof useMarket>,hint!:(change:Change)=>void;
 wallet.tradeIDs=async()=>({tradeIDs:[]});wallet.authorizeTrade=async()=>base.maker;
 wallet.tradeObserved=async()=>({});wallet.cacheTrades=async()=>{};
 wallet.watchMarket=(_after,change,state)=>{hint=change;state();return ()=>{};};
 wallet.service=async(operation,payload)=>{
  let result:unknown={},status=200;
  if(operation==="authenticate")result={actor:"maker"};
  if(operation==="snapshot"){
   const p=payload as {recent?:boolean;listed?:boolean};
   result={trades:p.recent?[await recent.promise]:p.listed?[]:[listed],cursor:"12"};
  }
  if(operation==="trade"){
   if(++reads===1){status=429;result={message:"Busy"};}
   else result=await detail.promise;
  }
  return {protocol:"arket.service.v1",network:NETWORK,service:"",id:"",operation,digest:"",status,payload:JSON.stringify(result)};
 };
 function Screen(){market=useMarket("maker");return <p>{market.selected?.state}</p>;}
 const host=document.body.appendChild(document.createElement("div")),root=createRoot(host);
 try{
  await act(async()=>root.render(<Screen/>));
  await until(()=>market.selected?.state==="listed"&&!!hint).catch(()=>{throw Error("Initial selection: "+market.error+" "+market.selected?.state);});
  await act(async()=>hint({kind:"trade_changed",trade_id:base.id,revision:"4"}));
  await until(()=>market.privateError==="Busy").catch(()=>{throw Error("Throttle: "+market.error+" reads="+reads);});
  for(let i=0;i<100&&reads<2;i++)await act(()=>new Promise<void>(done=>setTimeout(done,20)));
  if(reads!==2)throw Error("Detail refresh did not retry");
  const open=market.readSavedTrade({trade_id:base.id,seq:"15",action:"match",state:"matched",
   source:"peer",viewer_role:"buyer",occurred_at:new Date().toISOString()});
  await act(async()=>recent.resolve(matched));
  await until(()=>host.textContent==="matched").catch(()=>{throw Error("Room: "+host.textContent+" list="+market.activityTrades[0]?.state+" error="+market.error);});
  // The shared retry started before the match and still returns the old offer.
  await act(async()=>detail.resolve(listed));
  return {opened:(await open).revision,reads,room:host.textContent};
 }finally{await act(async()=>root.unmount());host.remove();}
}

// A deferred wallet check is independent of the coordinator's trade revision.
export async function roomSyncProbe(){
 (globalThis as typeof globalThis&{IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 const {trade:fixture,state,actor}=labFixture({scene:"funded",maker:"buyer",viewer:"seller"});
 const trade={...fixture,revision:"9007199254740993"};
 const reads:string[]=[],applied:string[]=[];
 let gate:ReturnType<typeof deferred>|undefined=deferred();
 const actions:TradeRoomActions={...wallet,
  tradeChat:async()=>({messages:[]}),
  tradeAction:async({trade,action})=>{
   if(action!=="sync")throw new Error("Unexpected trade action.");
   reads.push(trade.revision);
   return {trade:await (gate?.promise??trade)};
  }};
 const render=(current:Trade,wake:number,id=current.id,recoveryRevision=0)=>act(async()=>root.render(
  <TradeRoom trade={current} ownActor={actor} state={{...state,tradeSync:{id,wake},recoveryRevision}} wallet={actions}
   readRate={async()=>labRate()} onTrade={reply=>applied.push(reply.revision)} onActor={()=>{}} onWallet={()=>{}}
   onRecovery={()=>{}} chatRevision={0} receivedAt={0} at={LAB_TIME} availability={{state:()=>undefined,change:async()=>{}}}/>));
 const finish=async(value:Trade)=>act(async()=>{gate!.resolve(value);gate=undefined;});
 try{
  await render(trade,1);
  await render(trade,2);
  await render(trade,3);
  const held=reads.length;
  await finish(trade);
  const repeated=reads.length;
  await render(trade,4,"another-trade");
  const unrelated=reads.length;
  const newer={...trade,revision:"9007199254740994"};
  gate=deferred();
  await render(newer,4,"another-trade");
  const covered={...newer,revision:"9007199254740995"};
  await render(covered,4,"another-trade");
  await finish(covered);
  const coalesced=reads.length;
  gate=deferred();
  await render(covered,5);
  await render(covered,5,trade.id,1);
  await finish(covered);
  const recovered=reads.length;
  gate=deferred();
  await render(covered,6);
  await act(async()=>root.render(null));
  await finish(covered);
  return {held,repeated,unrelated,coalesced,recovered,applied:applied.length};
 }finally{gate?.resolve(trade);await act(async()=>root.unmount());host.remove();}
}
