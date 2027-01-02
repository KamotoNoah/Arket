import {createRoot} from "react-dom/client";
import {useEffect,useMemo,useState} from "react";
import {ArrowLeft,ArrowRight,ExternalLink,RotateCcw,Lock} from "lucide-react";
import {Button,Field} from "../ui/controls";
import {TradeRoom,type TradeRoomActions,type OfferReviewRequest} from "../trade/TradeRoom";
import {details, selectTradeAmount, type RulingApprovers} from "../trade/model";
import type {CaseChatEntry,ChatResult,WalletReply} from "../wallet/types";
import {LAB_SCENES,VIEWPORTS,LAB_SURFACES,LAB_SCENARIOS,LAB_TIME,labFixture,labRate,labCommand,labMessages,readSelection,normalizeSelection,selectionQuery,sceneInfo,type LabSelection,type SceneID,type TraderRole,type Viewport} from "./trade-scenes";
import type {Trade} from "../protocol";
import {MarketOffers,OwnedOffers,TradeList,ownOffer,useOfferAvailability,defaultMarketFilter,type MarketFilter} from "../trade/TradeLists";
import {RulingReview} from "../trade/RulingReview";
import {DisputeAllocation,allocationDraft,allocationFromDraft} from "../trade/DisputeAllocation";
import {returnContributions,allocateContributions} from "../trade/terms";
import {OfferWizard} from "../trade/OfferWizard";
import {OfferPresets} from "../trade/OfferPresets";
import type {OfferPreset} from "../trade/presets";
import {BackupIndicator,BackupDetails} from "../wallet/BackupStatus";
import type {BackupStatus} from "../wallet/backup-status";
import {ActivityRow,ActivityReceipt,PaymentHistory} from "../wallet/ActivityView";
import {marketDataset,labMove,labTrades,labDraft} from "./market-scenes";
import {labOfferPolicy} from "./offer-policy";
import "../ui/screens.css";
import {Brand} from "../ui/Brand";
import {TradeUpdates} from "../trade/TradeUpdates";
import {listenForTradeSounds,playTradeUpdate} from "../ui/feedback";
import {tradeSoundPlayer} from "../trade/update-sound";
import type {TradeUpdate} from "../trade/update-view";
import {TelegramInbox} from "./TelegramInbox";
import {announce} from "./telegram-lab";
import "./trade-lab.css";

const readPolicy=async()=>labOfferPolicy;
const initial=readSelection(location.search);
// The lab workspace already picks the screen; only a standalone preview frame
// needs its own switcher. Inside the lab the iframe shows the product screen.
const standalonePreview=window.self===window.top;

function BackupPreview(){
 const [complete,setComplete]=useState(false),[note,setNote]=useState("");
 const phase:BackupStatus["phase"]=complete?"complete":initial.scenario==="loading"?"copying":initial.scenario==="failed"?"pending":initial.scenario==="empty"?"empty":initial.scenario==="unknown"?"unknown":initial.scenario==="stale"?"idle":"copying";
 const status:BackupStatus={phase,total:phase==="empty"?0:4,pending:["copying","pending"].includes(phase)?4:0,batch:["empty","unknown","idle"].includes(phase)?0:4,
  destinations:[`ws://${"a".repeat(56)}.onion/relay`,"wss://relay.primal.net/","wss://relay.ditto.pub/"].map((url,i)=>({url,copied:complete?4:i===0?4:0,checkedAt:i===0||complete?LAB_TIME:undefined}))};
 return <><header className="shell-topbar"><span className="brand"><Brand/></span><div className="account-controls"><BackupIndicator status={status} onRetry={()=>setNote("Sample retry queued.")} onDetails={()=>setNote("Sample settings shown below.")}/><Button className="icon-button" aria-label="Sample lock control"><Lock aria-hidden="true"/></Button></div></header>
  <section className="settings-section" aria-label="Sample backup status"><BackupDetails status={status} onRetry={()=>setNote("Sample retry queued.")}/><Button onClick={()=>setComplete(true)}>Complete sample copying</Button>{note&&<p role="status">{note}</p>}</section></>;
}
const samplePresetDraft:Omit<OfferPreset,"id"|"name">={
  role:"seller",currency:"USD",paymentOptions:[{method:"ach",seconds:86400}],publicDuration:86400,
  range:true,minimum:"100",maximum:"200",premiumBps:250,fundingWindow:10800,
};

function TradePreview() {
  useEffect(listenForTradeSounds,[]);
  const soundUpdates=useMemo(()=>tradeSoundPlayer(playTradeUpdate),[]);
  const fixture=useMemo(()=>labFixture(initial),[]),dataset=useMemo(()=>marketDataset(initial),[]);
  const [trades,setTrades]=useState(dataset.trades),[trade,setTrade]=useState<Trade|undefined>(initial.surface==="room"?fixture.trade:undefined);
  const [creating,setCreating]=useState(false),[actors,setActors]=useState(dataset.actors);
  const [clock,setClock]=useState(LAB_TIME);
  const [surface,setSurface]=useState(initial.surface),[note,setNote]=useState(""),[offerReview,setOfferReview]=useState<OfferReviewRequest>();
  const [limits,setLimits]=useState<Record<string,number>>({}),[receipt,setReceipt]=useState<string>();
  const [failedOnce,setFailedOnce]=useState(false);
  const [updateUnread,setUpdateUnread]=useState(false),[updateCue,setUpdateCue]=useState<TradeUpdate[]>([]),[updateRows,setUpdateRows]=useState<TradeUpdate[]>([]);
  const [presetStore]=useState(()=>{
    let presets:OfferPreset[]=[{...samplePresetDraft,id:"sample-template",name:"Weekend bank transfer"}];
    return async (values?:OfferPreset[])=>{
      if(values)presets=values;
      return presets;
    };
  });
  const rulingTrade=useMemo(()=>labFixture({...initial,scene:"disputed"}).trade,[]);
  const [allocation,setAllocation]=useState(()=>allocationDraft(returnContributions(initial.maker))),[permission,setPermission]=useState<RulingApprovers>("either"),[rulingReview,setRulingReview]=useState(false);
  let reviewedAllocation;try{reviewedAllocation=allocationFromDraft(allocation);allocateContributions(rulingTrade,reviewedAllocation);}catch{reviewedAllocation=undefined;}
  const [preferredMethod,setPreferredMethod]=useState<string>();
  const [marketFilter,setMarketFilter]=useState<MarketFilter>(defaultMarketFilter);
  const actorFor=(current:Trade)=>actors[current.id]??fixture.actor;
  const messages=useMemo(()=>new Map<string,NonNullable<WalletReply["messages"]>>(),[]);
  const chatResults=useMemo(()=>new Set<(result:ChatResult)=>void>(),[]);
  const caseMessages=useMemo(()=>new Map<string,CaseChatEntry[]>(),[]);
  const onTrade=(current:Trade)=>{
    setTrades(old=>old.some(value=>value.id===current.id)?old.map(value=>value.id===current.id?current:value):[...old,current]);
    setTrade(old=>old?.id===current.id?current:old);
    if(surface==="market" && current.taker)setSurface("progress");
  };
  const actions:TradeRoomActions={
    tradeIdentity:async id=>({actor:actors[id]??fixture.actor,chatPublicKey:actors[id]??fixture.actor}),
    prepareMarketplace:async()=>{},prepareTrade:async()=>{},paymentInstructions:async()=>"",
    escrowRenewal:async()=>({}),
    bitcoinDispute:async()=>({}),
    markChatRead:async()=>({}),
    tradeChat:async (current,after)=>{
      if(initial.scenario==="failed"&&initial.scene==="payment_sent")throw new Error("Sample conversation could not be authenticated.");
      if(initial.scene==="verifying")return new Promise<WalletReply>(()=>{});
      const rows=messages.get(current.id)??(initial.scenario==="empty"?[]:labMessages(current));
      const suffix=rows.slice(after?rows.findIndex(row=>row.id===after)+1:0);
      return {messages:suffix.flatMap(m=>!m.pending||current.state==="matched"?[m]:
        current.state==="funded"?[{...m,pending:false}]:[])};
    },
    watchTradeChat:notify=>{
      chatResults.add(notify);
      return ()=>{chatResults.delete(notify);};
    },
    sendTradeChat:async(current,text)=>{
      const rows=messages.get(current.id)??(initial.scenario==="empty"?[]:labMessages(current));
      const id=`lab-message-${rows.length}`;
      const sender=actorFor(current)===current.maker?current.maker_role:current.maker_role==="buyer"?"seller":"buyer";
      const pending=sender==="seller"&&current.state==="matched";
      messages.set(current.id,[...rows,{id,actor:actorFor(current),text,pending}]);
      for(const notify of chatResults)notify({id,trade:current.id,status:pending?"held":"delivered"});
      if(!pending)announce("chat",current,clock,sender);
      return {id};
    },
    caseChat:async(current,after,message)=>{
      const d=details(current);
      const closed=current.state!=="disputed"||!!d.ruling||!!d.priorRuling;
      const rows:CaseChatEntry[]=caseMessages.get(current.id)??(initial.scenario==="empty"?[]:[
        {id:"lab-arbiter",author:"arbiter",createdAt:new Date(LAB_TIME-60000).toISOString(),
          text:"What time did you last check the transfer? Please include your time zone."},
      ]);
      if(message&&!closed&&!rows.some(row=>row.id===message.id)){
        rows.push({...message,author:"trader",createdAt:new Date(clock).toISOString()});
        caseMessages.set(current.id,rows);
      }
      return {messages:rows.slice(after?rows.findIndex(row=>row.id===after)+1:0),closed};
    },
    tradeEvidence:async(current,statement,chatDisclosure)=>{
      await pause();const d=details(current);
      return {trade:{...current,revision:String(BigInt(current.revision)+1n),details:JSON.stringify({...d,evidence:{...d.evidence,[actorFor(current)]:labCommand("evidence",actorFor(current),{statement,chatDisclosure})}})}};
    },
    tradeAction:async({trade:current,action,appearance,fiat,rate,paymentMethod,fundingClosure,autoPairLimitSats})=>{
      if(action==="sync"){
        if(initial.scene==="service-outage")throw new Error("The trade service could not be reached. Your saved operation is retained.");
        return {};
      }
      await pause();
      if(action==="pause"&&!failedOnce&&initial.scenario==="taken"){
        setFailedOnce(true);
        const taken=labMove(current,"matched");
        announce("match",taken,clock);
        return {trade:taken,availabilityFailure:"This offer was taken. Open the trade to continue."};
      }
      if(["pause","resume"].includes(action)&&!failedOnce&&["unknown","failed"].includes(initial.scenario)){
        setFailedOnce(true);
        if(initial.scenario==="unknown")throw new Error("Sample lost reply. Retry the saved result.");
        return {trade:current,availabilityFailure:"Sample refusal. The offer is unchanged."};
      }
      if(action==="discard"){const d=details(current);const discarded={...current,revision:String(BigInt(current.revision)+1n),details:JSON.stringify({...d,discardedAt:LAB_TIME/1000})};onTrade(discarded);return {trade:discarded};}
      const resumePayment=details(current).cancellationState==="payment_sent"?"payment_sent":"funded";
      const next:Partial<Record<typeof action,SceneID>>={pause:"paused",resume:"listed",publish:"listed",match:"matched",lock:"seller-funded",paid:"payment_sent",release:"completed",withdraw:"withdrawn",cancel_early:"early-cancelled",return_cancelled:"early-returned",cancel:"cancel-requested",decline:resumePayment,retract:resumePayment,refund:"refunded",dispute:"disputed",accept_ruling:"resolved"};
      const scene=next[action];if(!scene)return {};
      const base=action==="match"?selectTradeAmount(current,fiat!,rate):current;
      let projected=labMove(base,action==="cancel_early"&&fundingClosure?"bond-pending":scene,clock),d=details(projected);
      if(action==="publish"&&autoPairLimitSats!==undefined){
        d.offlinePairing={limitSats:autoPairLimitSats};
        if(current.maker_role==="buyer")d.buyerPermit="00".repeat(64);
      }
      if(action==="match"){
        projected.taker=actorFor(current);
        d.takerConsent=labCommand("match",projected.taker);
        d.paymentMethod=paymentMethod!;d.acceptedRate=rate;d.taker={...d.taker!,actor:actorFor(current),appearance};
      }
      if(action==="cancel_early"&&!fundingClosure){
        const original=details(current),actor=actorFor(current),consent=labCommand("cancel_early",actor,{previousState:"matched"});
        d={...original,outcome:"early_refund",paymentReadyAt:undefined,deadline:undefined,timingProof:undefined,earlyCancellation:{consent,returns:{[actor]:{consent,payout:{signedArkTx:"lab-only",checkpointTxs:[],pendingProof:"lab-only"},observed:"lab-observed-penalty"}}}};
      }
      if(action==="return_cancelled"){d={...details(current)};d.earlyCancellation=structuredClone(d.earlyCancellation!);d.earlyCancellation.returns[actorFor(current)]={consent:labCommand("return_cancelled",actorFor(current)),payout:{signedArkTx:"lab-only",checkpointTxs:[],pendingProof:"lab-only"},observed:"lab-observed-return"};}
      if(action==="cancel"){
        d.cancellation=labCommand("cancel",actorFor(current));
        d.cancellationState=current.state==="payment_sent"?"payment_sent":"funded";
        d.paymentReport=details(current).paymentReport;
      }
      if(action==="dispute")d.dispute=labCommand("dispute",actorFor(current));
      projected.details=JSON.stringify(d);onTrade(projected);announce(action,projected,clock);
      // The lab skips the intermediate settlement steps and has no live stream.
      const settled=["completed","refunded","resolved","withdrawn"].includes(projected.state);
      soundUpdates([{action:settled?"complete":action,state:projected.state,source:"you"}]);
      return {trade:projected};
    },
  };
  function simulate(current:Trade,scene:SceneID,action:string,at=clock){
    const projected=labMove(current,scene,at);
    onTrade(projected);
    announce(action,projected,at);
  }
  const availability=useOfferAvailability(actions,onTrade,fixture.actor);
  function pause(){return new Promise<void>(resolve=>setTimeout(resolve,400));}
  const readRate=useMemo(()=>async(currency:string)=>labRate(currency,LAB_TIME),[]);
  const all=labTrades(trades,surface,actors),limit=limits[surface]??25;
  const loading=initial.scenario==="loading",page={loaded:!loading,loading,next:all.length>limit?String(limit):undefined,error:""};
  const more=()=>setLimits(old=>({...old,[surface]:limit+25}));
  const open=(current:Trade,method?:string)=>{setPreferredMethod(method);setOfferReview(undefined);setTrade(current);};
  const create=()=>setCreating(true);
  const nav=(next:typeof surface)=>{setTrade(undefined);setSurface(next);setReceipt(undefined);};
  if(surface==="backups")return <main className="lab-frame-page" data-lab-preview><BackupPreview/></main>;
  const roomTerms=trade&&details(trade);
  const fundingRemaining=(roomTerms?.fundingDeadline??0)>clock/1000;
  const saleSecured=!!roomTerms?.makerBondPaired&&roomTerms.locks.length===2;
  const waitingForBuyer=trade?.maker_role==="buyer"||!!roomTerms?.makerBondPaired;
  const advanceFunding=trade&&fundingRemaining&&["matched","funded","payment_sent","cancelling"].includes(trade.state);
  const simulateFunding=trade?.state==="matched"&&!fixture.state.tradeFeedback?.[trade.id]?.pending&&(fundingRemaining||saleSecured)&&(trade.maker!==actorFor(trade)||waitingForBuyer);
  return <main className="lab-frame-page" data-lab-preview>
    {surface==="room"?<h1 className="lab-frame-caption">Visual preview · sample funds</h1>:<p className="lab-frame-caption">Visual preview · sample funds</p>}
    {initial.surface!=="room"&&<header className="page-title"><h1>{LAB_SURFACES[surface]}</h1>
      {surface==="offers"&&!trade&&<Button onClick={create}>Create offer</Button>}
    </header>}
    {initial.surface!=="room"&&standalonePreview&&<nav className="lab-surface-navigation" aria-label="Sample screens">{Object.entries(LAB_SURFACES).filter(([id])=>id!=="room").map(([id,label])=><Button key={id} variant="quiet" aria-current={surface===id?"page":undefined} onClick={()=>nav(id as typeof surface)}>{label}</Button>)}</nav>}
    {surface==="updates"&&<header className="shell-topbar"><span className="brand"><Brand/></span><div className="account-controls">
      <TradeUpdates recent={updateRows} cues={updateCue} hasUnread={updateUnread} unread={()=>updateUnread}
        history={async()=>({updates:updateRows})} dismiss={()=>setUpdateCue([])}
        onOpen={async()=>{open(labMove(fixture.trade,"payment_sent"));setUpdateUnread(false);}}/>
    </div></header>}
    {trade?<aside className="trade-detail" aria-label="Trade room" data-trade-panel>
      <TradeRoom navigation={{backLabel:surface==="market"?"Back to Market":"Back to your trades",
          onBack:()=>initial.surface==="room"?setNote("This is a visual preview. Use the state picker to open another moment."):setTrade(undefined)}}
        trade={trade} preferredMethod={preferredMethod} state={fixture.state} ownActor={actorFor(trade)} wallet={actions} readRate={readRate} availability={availability}
        available={initial.scenario!=="stale"} confirmed={initial.scenario!=="stale"&&initial.scene!=="verifying"} offerReview={offerReview} at={clock} chatRevision={0} receivedAt={0}
        onTrade={onTrade} onActor={()=>{}} onRecovery={()=>setNote("Open backup & recovery in your wallet.")} onWallet={()=>setNote("Preview only: no funds moved. Open Arket from the lab header to use your wallet.")}/>
      {(advanceFunding||simulateFunding)&&<div className="lab-step-controls" aria-label="Simulated funding events">
        {simulateFunding&&<Button onClick={()=>{
          simulate(trade,"funded","payout");
          soundUpdates([{action:"payout",state:"funded",source:"peer"}]);
        }}>{waitingForBuyer?"Simulate buyer wallet returning":"Simulate seller funding"}</Button>}
        {advanceFunding&&<Button onClick={()=>setClock(roomTerms!.fundingDeadline!*1000)}>Advance to funding deadline</Button>}
      </div>}
      {roomTerms?.earlyCancellation?.makerTimeout&&trade.state==="refunding"&&<Button onClick={()=>{
        const at=roomTerms.earlyCancellation!.penalty!.at*1000;
        setClock(at);simulate(trade,"bond-settled","maker_penalty",at);
      }}>Advance to bond settlement</Button>}
      {trade.state==="releasing"&&<div className="lab-step-controls">
        <Button onClick={()=>simulate(trade,"completed","complete")}>Simulate Bitcoin arrival</Button>
      </div>}
    </aside>:surface==="updates"?<Button onClick={()=>{
      const event:TradeUpdate={seq:String(updateRows.length+1),trade_id:fixture.trade.id,action:"paid",state:"payment_sent",source:"peer",viewer_role:"seller",occurred_at:new Date(LAB_TIME).toISOString()};
      soundUpdates([event]);
      setUpdateRows(rows=>[event,...rows]);setUpdateCue(rows=>[...rows,event]);setUpdateUnread(true);
      announce("paid",labMove(fixture.trade,"payment_sent"),clock);
    }}>Show payment report</Button>:surface==="market"?<MarketOffers filter={marketFilter} onFilter={setMarketFilter} at={LAB_TIME} trades={loading?[]:all.slice(0,limit)} actorFor={actorFor} onOpen={open} page={page} onMore={more}
      onCreate={create} onOwnOffers={()=>nav("offers")}/>:
    surface==="offers"?<OwnedOffers at={LAB_TIME} trades={loading?[]:[...all.slice(0,limit),...trades.filter(current=>!ownOffer(current,actorFor(current)))]} actorFor={actorFor} onOpen={open} availability={availability} page={page} onMore={more}
      onClose={(current,action)=>{open(current);setOfferReview({trade:current,action:action??"withdraw"});}}/>:
    surface==="arbitration"?<section aria-label="Sample ruling review" className="form-stack"><Button onClick={()=>setAllocation(allocationDraft(returnContributions(initial.maker)))}>Return contributions</Button>
      <DisputeAllocation trade={rulingTrade} draft={allocation} onChange={setAllocation}/><Field label="Who may approve"><select value={permission} onChange={event=>setPermission(event.target.value as RulingApprovers)}><option value="buyer">Buyer</option><option value="seller">Seller</option><option value="either">Either trader</option></select></Field>
      <Button disabled={!reviewedAllocation} onClick={()=>setRulingReview(true)}>Review ruling</Button><RulingReview open={rulingReview} trade={rulingTrade} allocation={reviewedAllocation} approvers={permission} onBack={()=>setRulingReview(false)} onConfirm={()=>{setRulingReview(false);setNote("Sample ruling confirmed. No signature or payment was created.");}}/>
    </section>:surface==="templates"?<section aria-label="Sample offer templates"><OfferPresets store={presetStore} visible methodsReady draft={samplePresetDraft}
      initialSelection="sample-template" apply={()=>{}}/>
      <p className="caption">Sample editable terms. No wallet access, saved quote or spending approval.</p>
    </section>:surface==="wallet"?<section aria-label="Wallet activity">
      {loading?<p role="status">Updating wallet activity...</p>:<PaymentHistory items={dataset.activity.slice(0,limit)} showEmpty>{row=><ActivityRow row={row} selected={receipt===row.id}
        onMovementReceipt={setReceipt} openWallet={()=>row.tradeID?open(trades.find(trade=>trade.id===row.tradeID)!):setReceipt(row.id)} checkBitcoin={async()=>setNote("Sample receipt is already observed; no provider was contacted.")}>
        {receipt===row.id&&<ActivityReceipt row={row} onClose={()=>setReceipt(undefined)}/>}
      </ActivityRow>}</PaymentHistory>}
      {dataset.activity.length>limit&&<Button onClick={more}>More wallet activity</Button>}
    </section>:<TradeList trades={loading?[]:all.slice(0,limit)} actorFor={actorFor} onOpen={open} page={page} onMore={more} history={surface==="history"}/>
    }
    {creating&&<OfferWizard open account={fixture.actor} creating={false} error="" presetStore={presetStore}
      readPolicy={readPolicy} readRate={readRate} onClose={()=>setCreating(false)}
      onCreate={async (terms,reviewDeposit)=>{
        const draft=labDraft(terms,clock);
        soundUpdates([{action:"draft",state:draft.state,source:"you"}]);
        setActors(old=>({...old,[draft.id]:draft.maker}));
        onTrade(draft);setPreferredMethod(undefined);setOfferReview(reviewDeposit?{trade:draft,action:"publish"}:undefined);
        setTrade(draft);setSurface("offers");setCreating(false);
      }}/>}
    {note&&<p className="lab-frame-note" role="status">{note}</p>}
  </main>;
}

const inboxOpen=()=>new URLSearchParams(location.search).get("telegram")==="1";
function TradeLab() {
  const [telegram,setTelegram]=useState(inboxOpen);
  function link(next:LabSelection,show:boolean){
    const query=selectionQuery(next);
    if(show)query.set("telegram","1");
    return `?${query}`;
  }
  const [selection,setSelection]=useState(initial),[revision,setRevision]=useState(0),[query,setQuery]=useState(""),[share,setShare]=useState<""|"copied"|"manual">("");
  const selected=sceneInfo(selection.scene),dimensions=VIEWPORTS[selection.viewport];
  function select(next:LabSelection) {
    next=normalizeSelection(next);
    history.pushState(null,"",link(next,telegram));
    setSelection(next);setShare("");
  }
  useEffect(()=>{
    const restore=()=>{setTelegram(inboxOpen());setSelection(readSelection(location.search));setShare("");};
    window.addEventListener("popstate",restore);
    return()=>window.removeEventListener("popstate",restore);
  },[]);
  function step(direction:number){
    const index=LAB_SCENES.findIndex(scene=>scene.id===selection.scene);
    select({...selection,scene:LAB_SCENES[(index+direction+LAB_SCENES.length)%LAB_SCENES.length].id});
  }
  async function copyLink(){
    try{await navigator.clipboard.writeText(location.href);setShare("copied");}
    catch{setShare("manual");}
  }
  const frameQuery=selectionQuery(selection);frameQuery.set("frame","1");frameQuery.set("replay",String(revision));
  const frameURL=`?${frameQuery}`;
  const scenes=LAB_SCENES.filter(scene=>`${scene.group} ${scene.label} ${scene.description}`.toLowerCase().includes(query.toLowerCase()));
  return <main className="lab-workspace" data-trade-lab>
    <header className="lab-header">
      <div><span className="brand"><Brand/></span><h1>Trade lab</h1><p>Sample trades only. No wallet access or payments.</p></div>
      <div className="lab-header-actions">
        <Button aria-expanded={telegram} aria-controls="lab-inbox" onClick={()=>{
          history.replaceState(null,"",link(selection,!telegram));setTelegram(!telegram);setShare("");
        }}>{telegram?"Hide inbox":"Telegram inbox"}</Button>
      </div>
    </header>
    <div className="lab-controls" aria-label="Preview controls">
      <Field label="Screen"><select value={selection.surface} onChange={event=>select({...selection,surface:event.target.value as LabSelection["surface"]})}>{Object.entries(LAB_SURFACES).map(([id,label])=><option value={id} key={id}>{label}</option>)}</select></Field>
      <Field label="Scenario"><select value={selection.scenario} onChange={event=>select({...selection,scenario:event.target.value as LabSelection["scenario"]})}>{Object.entries(LAB_SCENARIOS).map(([id,label])=><option value={id} key={id}>{label}</option>)}</select></Field>
      <Field label="Rows per list"><select value={selection.count} onChange={event=>select({...selection,count:Number(event.target.value) as LabSelection["count"]})}>{[0,5,50,250].map(count=><option value={count} key={count}>{count}</option>)}</select></Field>
      <Field label="Dataset seed"><input value={selection.seed} maxLength={24} onChange={event=>select({...selection,seed:event.target.value.replace(/[^a-zA-Z0-9_-]/g,"")})}/></Field>
      <Field label="Starting state"><select title={selected.label} value={selection.scene} onChange={event=>select({...selection,scene:event.target.value as SceneID})}>{Array.from(new Set(LAB_SCENES.map(scene=>scene.group))).map(group=><optgroup label={group} key={group}>{LAB_SCENES.filter(scene=>scene.group===group).map(scene=><option key={scene.id} value={scene.id}>{scene.label}</option>)}</optgroup>)}</select></Field>
      <Field label="View as"><select value={selection.viewer} disabled={"makerOnly" in selected} onChange={event=>select({...selection,viewer:event.target.value as TraderRole})}><option value="buyer">Buyer</option><option value="seller">Seller</option></select></Field>
      <Field label="Offer created by"><select value={selection.maker} onChange={event=>select({...selection,maker:event.target.value as TraderRole})}><option value="buyer">Buyer</option><option value="seller">Seller</option></select></Field>
      <Field label="Screen size"><select value={selection.viewport} onChange={event=>select({...selection,viewport:event.target.value as Viewport})}>{Object.entries(VIEWPORTS).map(([id,value])=><option key={id} value={id}>{value.label} · {value.width}px</option>)}</select></Field>
      <div className="lab-step-controls"><Button aria-label="Previous state" onClick={()=>step(-1)}><ArrowLeft size={16}/></Button><Button aria-label="Next state" onClick={()=>step(1)}><ArrowRight size={16}/></Button><Button aria-label="Reset preview" onClick={()=>setRevision(n=>n+1)}><RotateCcw size={16} aria-hidden="true"/>Reset</Button><Button variant="quiet" onClick={()=>void copyLink()}>{share==="copied"?"Link copied":"Copy link"}</Button></div>
      {"makerOnly" in selected&&<span className="lab-role-note">Only the offer creator can see this state.</span>}
    </div>
    {share==="manual"&&<p role="status">Copy this preview link from your browser's address bar.</p>}
    <div className="lab-layout" data-inbox={telegram}>
      <nav className="lab-scenes" aria-label="Trade states">
        <label className="lab-search">Find a state<input type="search" value={query} onChange={event=>setQuery(event.target.value)} placeholder="Payment, refund, dispute…"/></label>
        {Array.from(new Set(scenes.map(scene=>scene.group))).map(group=><section key={group}>
          <h2>{group}</h2>
          {scenes.filter(scene=>scene.group===group).map(scene=><button key={scene.id} type="button" aria-current={scene.id===selection.scene?"page":undefined} onClick={()=>select({...selection,scene:scene.id})}><span>{scene.label}</span><small>{scene.description}</small></button>)}
        </section>)}
        {!scenes.length&&<p className="lab-no-results">No matching states. Try another word.</p>}
      </nav>
      <TelegramInbox key={revision} selection={selection} open={telegram}/>
      <section className="lab-preview" aria-label="Selected preview">
        <header className="lab-preview-header"><div><h2>{selected.label}</h2><p>{selected.description}</p></div><a href={frameURL} target="_blank" rel="noreferrer">Open at full size <ExternalLink size={15} aria-hidden="true"/></a></header>
        <div className="lab-canvas"><iframe title="Interactive trade preview" key={frameURL} src={frameURL} width={dimensions.width} height={dimensions.height} sandbox="allow-scripts allow-same-origin allow-forms"/></div>
        <footer className="lab-preview-footer"><span>Starting state: {selected.label} · {selection.viewer} · maker: {selection.maker}</span><span>{dimensions.width} × {dimensions.height}</span></footer>
      </section>
    </div>
  </main>;
}

createRoot(document.getElementById("root")!).render(new URLSearchParams(location.search).has("frame")?<TradePreview/>:<TradeLab/>);
