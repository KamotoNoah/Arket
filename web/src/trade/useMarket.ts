import {ownedTrades} from "./owned-trades";
import {marketListings} from "./listings";
import {inactiveDraft} from "./catalog";
import {prioritizeTrades} from "./attention";
import { useCallback,useMemo,useEffect, useEffectEvent, useRef, useState } from "react";
import {
  request,
  RequestError,
  savedTradeFailure,
} from "./client";
import { all, rememberTrades, type TradeView } from "./storage";
import type {Session,Snapshot,Trade} from "../protocol";
import {wallet} from "../wallet/client";
import type {WalletReply} from "../wallet/types";
import {closedTrade} from "./view";
import {marketReads,privateTradeReads,tradeUpdateTarget,type MarketReadWarnings} from "./market-reads";
import {personaGrants} from "./persona-grants";
import {useTradeUpdates} from "./useTradeUpdates";
import type {TradeDestination,TradeUpdate,TradeUpdatePage} from "./update-view";

type Scope="market"|"active"|"history";
type Page={next?:string;loaded:boolean;loading:boolean;error:string};
type ReadTarget = {kind:"listing"|"recipient";id:string} | {kind:"recent"} | {kind:"updateHeads";ids:string[]};
const initialPages=():Record<Scope,Page>=>({market:{loaded:false,loading:false,error:""},active:{loaded:false,loading:false,error:""},history:{loaded:false,loading:false,error:""}});

export function useMarket(actor?: string, recoveryRevision?: number, chatVisible=false, updatesEnabled=false, transportReady=true) {
  const [observer,setObserver]=useState<{session:Session;reads:ReturnType<typeof marketReads>}>();
  const session=observer?.session;
  const [listings, setListings] = useState<Trade[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [selection, setSelected] = useState<Trade>();
  const book=useMemo(()=>marketListings({storage:()=>localStorage,publish:setListings,select:setSelected}),[actor]);
  const [readWarnings,setReadWarnings]=useState<MarketReadWarnings>();
  const [openingError,setOpeningError]=useState("");
  const [authenticationError,setAuthenticationError]=useState("");
  const [publicError,setPublicError]=useState(""),[privateError,setPrivateError]=useState("");
  const [grantError,setGrantError]=useState("");
  const [streamError,setStreamError]=useState("");
  const [connected, setConnected] = useState(false);
  const [ready, setReady] = useState(false);
  const [hydratedActor,setHydratedActor]=useState<string>();
  const [checking,setChecking]=useState(false);
  const [reconnect, setReconnect] = useState(0);
  const [chatUpdate,setChatUpdate]=useState<{id:string;revision:number}>();
  const [actorVersion,showActors]=useState(0);
  const [pages,setPages]=useState(initialPages),[ownReady,setOwnReady]=useState(false),[openingTrade,setOpeningTrade]=useState<string>();
  const [pendingAvailability,setPendingAvailability]=useState<NonNullable<import("../wallet/types").WalletReply["pendingAvailability"]>>([]);
  const actors=useRef(new Map<string,string>());
  const accountScope=useRef({actor,recoveryRevision});
  if(accountScope.current.actor!==actor||accountScope.current.recoveryRevision!==recoveryRevision)accountScope.current={actor,recoveryRevision};
  const scope=accountScope.current;
  const alive = useRef(true);
  const privateReader=useRef<ReturnType<typeof privateTradeReads>|undefined>(undefined);
  const previousActor=useRef<string|undefined>(undefined);
  const pageReader=useRef<((scope:Scope,reset?:boolean)=>Promise<void>)|undefined>(undefined);
  const detailReader=useRef<((trade:Trade)=>Promise<void>)|undefined>(undefined);
  const projection=useMemo(()=>ownedTrades({
    publish:setTrades,
    saveViews:rememberTrades,
    notifyWorker:trade=>wallet.tradeObserved(trade),
    cacheWorker:trades=>accountScope.current.actor===actor?wallet.cacheTrades(trades):Promise.resolve(),
    opened:id=>setOpeningTrade(old=>old===id?undefined:old),
  }),[actor]);
  const {hasRevision}=projection;
  const selected=selection&&projection.choose(selection);
  const visibleChat=useEffectEvent(()=>chatVisible&&session?.actor===actor?selected?.id:undefined);
  const refreshChat=(id:string)=>setChatUpdate(old=>({id,revision:(old?.revision??0)+1}));
  const observeLoaded=useEffectEvent((id?:string)=>{
    if(actor&&session?.actor===actor)projection.retry(id);
  });
  const upsert = (trade: Trade) => {
    if(accountScope.current===scope)privateReader.current?.publish(trade);
  };
  useEffect(() => {
    pageReader.current=undefined;detailReader.current=undefined;privateReader.current=undefined;setOwnReady(false);setChecking(!!actor);
    setPublicError("");setPrivateError("");setGrantError("");setStreamError("");setAuthenticationError("");setReadWarnings(undefined);setConnected(false);
    const continuing=previousActor.current===actor;
    const pageState=continuing?{...pages}:initialPages();
    for(const key of ["market","active","history"] as const)pageState[key]={...pageState[key],loading:false};
    setPages({...pageState});
    const previousTrades=continuing?trades:[],previousSelected=continuing?selected:undefined;
    if(previousActor.current!==actor){
      previousActor.current=actor;actors.current.clear();
      if(actor)book.restore();
      setTrades([]);setSelected(undefined);setChatUpdate(undefined);setReady(false);setOpeningTrade(undefined);setPendingAvailability([]);
    }
    if (!actor) {
      alive.current = false;
      setObserver(undefined);
      setReady(false);
      setConnected(false);
      setListings([]);
      setTrades([]);
      setSelected(undefined);
      return;
    }
    alive.current = true;
    let disposed = false;
    let stopStream:(()=>void)|undefined;
    const owned=projection.ids;
    let priority=new Set<string>();
    // A failed recent grant needs the read's backoff. Its warning follows
    // that trade across retries from any page, independently of read errors.
    const retryRecentGrants=new Error("Retry recent persona grants.");
    const current=()=>!disposed&&accountScope.current===scope;
    const reads=marketReads({current,warnings:setReadWarnings,
      failed:error=>{
        if(error===retryRecentGrants)return {retry:true,silent:true};
        if(error instanceof RequestError&&error.status===401)setReconnect(n=>n+1);
        return {retry:!(error instanceof RequestError)||error.status===408||error.status===429||error.status>=500};
      },
    });
    const privateReads=privateTradeReads({pass:reads,projection,previous:previousTrades,
      load:id=>request<Trade>("trade",{id}),accepted:trade=>{
        book.observe(trade);
        reads.checkCoverage("listing:"+trade.id);
      }});
    privateReader.current=privateReads;
    const refresh = <T>(target: ReadTarget, apply: (value: T) => void|Promise<void>, missing?:()=>void, revision?:bigint) => {
      const key=target.kind==="recent"?"recent":target.kind==="updateHeads"?"updates:"+target.ids.join(","):target.kind+":"+target.id;
      const satisfied=()=>revision!==undefined&&(target.kind==="listing"?book.hasRevision(target.id,revision):
        target.kind==="recipient"&&hasRevision("recipient",target.id,revision));
      return reads.refresh(key,{revision,satisfied,load:async()=>{
        try{
          const value=await (target.kind==="recent"?request<T>("snapshot",{recent:true,known:privateReads.known()})
            :target.kind==="updateHeads"?request<T>("changes",{heads:target.ids})
            :target.kind==="listing"?request<T>("listing",{id:target.id})
            :request<T>("trade",{id:target.id,summary:true}));
          if(current())await apply(value);
        }catch(error){
          if(!current()||satisfied())return;
          if(error instanceof RequestError&&error.status===404&&missing)missing();
          else throw error;
        }
      }});
    };
    const grants=personaGrants({
      current,
      authorize:id=>wallet.authorizeTrade(id,actor),
      accepted:personas=>{
        let changed=false;
        for(const [id,persona] of personas){
          if(actors.current.get(id)===persona)continue;
          actors.current.set(id,persona);
          changed=true;
        }
        if(changed)showActors(n=>n+1);
      },
      failures:errors=>{
        const messages=new Set(Array.from(errors.values(),savedTradeFailure));
        setGrantError(messages.size?"Some saved trades couldn’t be loaded. " + [...messages].join(" ") + " This is separate from wallet spending permission.":"");
      },
      checkUpdates:updatesEnabled?ids=>refresh<TradeUpdatePage>({kind:"updateHeads",ids},page=>{
        updates.grant(ids);
        updates.ingest(page.updates,"heads");
      }):undefined,
    });
    const pageWork=new Map<Scope,Promise<void>>();
    const loadPage=(scope:Scope,reset=false):Promise<void>=>{
      const existing=pageWork.get(scope);if(existing)return existing;
      if(!reset&&pageState[scope].loaded&&!pageState[scope].next&&!pageState[scope].error)return Promise.resolve();
      const after=reset?undefined:pageState[scope].next;
      const history=scope==="history"?[...owned].sort().filter(id=>!after||id>after):[];
      const candidates=history.filter(id=>!priority.has(id)||!grants.granted.has(id)),historyIDs=candidates.slice(0,50);
      const through=candidates.length>50?historyIDs.at(-1):history.at(-1);
      const input={listed:scope==="market",history:scope==="history",...(after?{after}:{}),...(through?{through}:{})};
      pageState[scope]={...pageState[scope],loading:true,error:""};setPages({...pageState});
      const work=(async()=>{
        try{
          const authorized=scope!=="history"||await grants.request(historyIDs);if(!current())return;
          const snapshot=await request<Snapshot>("snapshot",input);if(!current())return;
          if(snapshot.next&&(!snapshot.trades.length||snapshot.next!==snapshot.trades.at(-1)!.id||after&&snapshot.next<=after))throw new Error("The platform returned an invalid page boundary.");
          if(scope==="market"){
            book.page(snapshot.trades);
            for(const trade of snapshot.trades)reads.checkCoverage("listing:"+trade.id);
          }
          else {
            privateReads.page(scope==="history"?"history":reset?"active":"more",snapshot.trades);
            if(scope==="active"){
              setSelected(old=>old??snapshot.trades.find(value=>!["draft","listed","paused"].includes(value.state))??snapshot.trades[0]);
            }
          }
          if(!authorized)throw new Error("Some history identities could not be authorized. Retry history; your active trades remain available.");
          const next=snapshot.next??(through&&[...owned].some(id=>id>through)?through:undefined);
          pageState[scope]={next,loaded:true,loading:false,error:""};
        }catch(error){
          if(!current())return;
          pageState[scope]={...pageState[scope],loading:false,error:error instanceof Error?error.message:"Could not load these trades."};
          if(error instanceof RequestError&&error.status===401)setReconnect(n=>n+1);
        }finally{pageWork.delete(scope);if(current())setPages({...pageState});}
      })();pageWork.set(scope,work);return work;
    };
    pageReader.current=loadPage;
    const refreshDetail=privateReads.observe;
    detailReader.current=async trade=>{
      if(hasRevision("detail",trade.id,BigInt(trade.revision)))return;
      setOpeningTrade(trade.id);
      try{
        if(await grants.request([trade.id])&&current())await refreshDetail(trade.id,BigInt(trade.revision));
      }finally{if(current())setOpeningTrade(old=>old===trade.id?undefined:old);}
    };
    const discoverRecipient=(id:string,revision?:bigint)=>refresh<Trade>({kind:"recipient",id},async summary=>{
      if(!current())return;projection.recipientHint(summary);
      let needsRecovery=false;
      if(closedTrade(summary)){
        const reply=await wallet.tradeObserved(summary);
        if(typeof reply.recipientRecoveryRequired!=="boolean")throw new Error("Recipient recovery could not be checked. Checking this saved trade again.");
        needsRecovery=reply.recipientRecoveryRequired;
      }
      if(!current())return;
      if(!closedTrade(summary)||needsRecovery)await refreshDetail(id,BigInt(summary.revision),full=>{if(!closedTrade(full))setSelected(old=>old??full);});
      else {
        // This scope checked canonical local material, rather than treating a
        // terminal display row as acknowledgement. Fresh sessions check again.
        projection.recipientChecked(id,BigInt(summary.revision));
      }
    },undefined,revision);
    // The device's encrypted display cache renders owned trades, offers and
    // personas before any route is ready. It is display only: grants, snapshot
    // reads and the cursor stream replace it with current coordinator state.
    const seed=(membership:WalletReply)=>{
      if(!current())return;
      const cached=membership.cachedTrades??[];
      for(const trade of cached){
        const persona=membership.cachedActors?.[trade.id];
        if(persona&&actors.current.get(trade.id)!==persona)actors.current.set(trade.id,persona);
      }
      // Never record authenticated detail completeness or listing revisions
      // from saved display rows, even for an exact revision match.
      projection.apply("cache",cached);
      setSelected(old=>old??cached.find(trade=>!["draft","listed","paused"].includes(trade.state))??cached[0]);
    };
    // Local reads do not wait for the route; the authenticated pass follows.
    const displaySaved=(display:WalletReply)=>{
      if(!current())return;
      seed(display);setHydratedActor(actor);if(!transportReady)setChecking(false);
    };
    const initialMembership=wallet.tradeIDs(displaySaved);
    void initialMembership.then(membership=>{if(current())setPendingAvailability(membership.pendingAvailability??[]);},()=>{});
    if(!transportReady){
      return () => {
        disposed = true;
        alive.current = false;pageReader.current=undefined;detailReader.current=undefined;
        reads.close();
      };
    }
    const start = async () => {
      try {
        const session = await request<Session>("authenticate",{public_key:actor});
        if(!current())return;
        setObserver({session,reads});
        await Promise.all([openMarket(),openPrivate()]);
      }catch(error){if(current())setAuthenticationError(error instanceof Error?error.message:"Could not connect to the platform.");}
      finally{if(current())setChecking(false);}
    };
    async function openMarket(){
      const applySnapshot=book.snapshot();
      pageState.market={...pageState.market,loading:true,error:""};setPages({...pageState});
      try{
        const market=await request<Snapshot>("snapshot",{listed:true});
        if(!current())return;
        applySnapshot(market.trades);
        pageState.market={next:market.next,loaded:true,loading:false,error:""};setPages({...pageState});
        if(updatesEnabled)updates.start(market.cursor);
        let gap=continuing?previousSelected?.id:undefined,chatHint:string|undefined;
        let updateBatch:TradeUpdate[]=[];
        stopStream=wallet.watchMarket(market.cursor,change=>{
          if(disposed||accountScope.current!==scope)return;
          if(updatesEnabled&&change.update)updateBatch.push(change.update);
          if(change.kind==="listing_changed"||change.kind==="listing_removed"){
            if(!book.applyChange(change))void refresh<Trade>({kind:"listing",id:change.trade_id},trade=>{
              if(trade.id!==change.trade_id||BigInt(trade.revision)<BigInt(change.revision))
                throw new Error("Offer update is still loading.");
              book.observe(trade);
            },()=>book.remove(change.trade_id,change.revision),BigInt(change.revision));
            else reads.checkCoverage("listing:"+change.trade_id);
          }
          else if(change.kind==="chat_changed"){
            if((!change.update||tradeUpdateTarget(change.update.action)==="chat")&&change.trade_id===visibleChat())chatHint=change.trade_id;
          }
          else {
            if(owned.has(change.trade_id)&&closedTrade(projection.hint(change.trade_id)??{state:"matched"})&&!hasRevision("detail",change.trade_id)){
              void discoverRecipient(change.trade_id,BigInt(change.revision));return;
            }
            if(hasRevision("detail",change.trade_id,BigInt(change.revision)))observeLoaded(change.trade_id);
            void refreshDetail(change.trade_id,BigInt(change.revision));
          }
        },error=>{
          if(disposed||accountScope.current!==scope)return;
          if(updateBatch.length){
            updates.ingest(updateBatch,"live");
            updateBatch=[];
          }
          setConnected(!error);
          if(error){
            gap=visibleChat();
            if(["session_required","cursor_reset"].includes((error as {code?:string}).code??""))setReconnect(n=>n+1);
            else setStreamError(error.message);
            return;
          }
          setStreamError("");
          observeLoaded();
          const id=visibleChat();
          if(id&&(chatHint===id||gap===id))refreshChat(id);
          chatHint=gap=undefined;
        });
        if(previousSelected?.state==="listed"&&!market.trades.some(trade=>trade.id===previousSelected.id))
          void refresh<Trade>({kind:"listing",id:previousSelected.id},book.observe,()=>book.remove(previousSelected.id,previousSelected.revision));
      }catch(error){if(current()){
        pageState.market={...pageState.market,loading:false};setPages({...pageState});
        setPublicError(error instanceof Error?error.message:"Could not load offers.");
      }}
    }
    async function openPrivate(){
      try{
        const [cached,membership]=await Promise.all([all<TradeView>("views").catch(()=>[]),initialMembership.catch(()=>wallet.tradeIDs(displaySaved))]);
        if(!current())return;
        setPendingAvailability(membership.pendingAvailability??[]);
        projection.membership(membership.tradeIDs??[],cached);
        priority=privateReads.priority(membership.pendingTradeIDs??[],previousSelected);
        setReady(true);
        await grants.active(priority,async()=>{
          await loadPage("active",true);
          if(current())setOwnReady(true);
        });
        if(!current())return;
        // The account read covers up to ten recent trades without enumerating history.
        await refresh<Snapshot>({kind:"recent"},async recent=>{
          const authorized=await grants.request(recent.trades.map(trade=>trade.id));
          if(!current())return;
          privateReads.page("recent",recent.trades);
          if(!authorized)throw retryRecentGrants;
        });

        // Recipient material is independent of display and outgoing operations.
        // Each authorized summary supplies exact locators for the worker check.
        const unknown=await privateReads.reconcile(grants.granted);
        await grants.request(unknown,id=>discoverRecipient(id));
      }catch(error){if(current())setPrivateError(error instanceof Error?error.message:"Could not load saved trades.");}
    }
    void start();
    return () => {
      disposed = true;
      alive.current = false;pageReader.current=undefined;detailReader.current=undefined;
      stopStream?.();
      reads.close();
    };
  }, [reconnect, actor, recoveryRevision, transportReady]);
  // Opening signed terms is specific to this selection. A public summary
  // can satisfy a listing refresh without satisfying the open room.
  const selectedListing=chatVisible&&selected?.listing_display&&!selected.details?selected:undefined;
  useEffect(()=>{
    if(!selectedListing||!actor||observer?.session.actor!==actor||!observer.reads.current())return;
    let live=true;
    const {id,revision}=selectedListing;
    setOpeningTrade(id);
    void request<Trade>("listing",{id}).then(full=>{
      if(!live||!observer.reads.current())return;
      book.opened(selectedListing,full);
      observer.reads.checkCoverage("listing:"+id);
    }).catch(error=>{
      if(!live||!observer.reads.current())return;
      if(error instanceof RequestError&&error.status===404){
        book.remove(id,revision);
        observer.reads.checkCoverage("listing:"+id);
      }
      setOpeningError(error instanceof Error?error.message:"Could not open this offer.");
    }).finally(()=>{if(live)setOpeningTrade(old=>old===id?undefined:old);});
    return ()=>{live=false;setOpeningError("");setOpeningTrade(old=>old===id?undefined:old);};
  },[selectedListing,actor,scope,observer,reconnect,transportReady]);
  const currentSession=!!actor&&session?.actor===actor;
  // Locally known trades are displayable as soon as the device cache or the
  // saved membership is read; live reads and the stream still need the session.
  const scoped=!!actor&&previousActor.current===actor&&(currentSession||hydratedActor===actor);
  // The private queue has one alarm for the next deadline, reminder or draft
  // expiry. Neither background waiting nor a wall-clock tick reloads history.
  const activityTrades=useMemo(()=>scoped?trades:[],[trades,scoped]);
  // Grants can arrive after the display rows. Invalidate role-dependent lists
  // once per changed batch, including when the trade revision stays the same.
  const ownActor=useCallback((trade:Trade)=>accountScope.current===scope?actors.current.get(trade.id):undefined,[scope,actorVersion]);
  const [clock,setClock]=useState(0);
  const queue=useMemo(()=>{
    const now=Date.now(),active:Trade[]=[],history:Trade[]=[];
    let draftExpiry=Infinity;
    for(const trade of activityTrades){
      if(inactiveDraft(trade,now))continue;
      if(closedTrade(trade,ownActor(trade))){history.push(trade);continue;}
      active.push(trade);
      if(trade.state==="draft"&&trade.details){
        const expiry=JSON.parse(trade.details).draftExpiresAt;
        if(expiry*1000>now)draftExpiry=Math.min(draftExpiry,expiry);
      }
    }
    const queue=prioritizeTrades(active,ownActor,Math.floor(now/1000));
    return {...queue,history,next:Math.min(queue.next,draftExpiry)};
  },[activityTrades,ownActor,clock]);
  useEffect(()=>{
    const due=queue.next*1000;
    if(!Number.isFinite(due))return;
    const update=()=>setClock(n=>n+1);
    const resume=()=>{if(document.visibilityState==="visible"&&Date.now()>=due)update();};
    const timer=setTimeout(update,Math.min(2147483647,Math.max(0,due-Date.now())));
    document.addEventListener("visibilitychange",resume);
    return ()=>{clearTimeout(timer);document.removeEventListener("visibilitychange",resume);};
  },[queue.next,clock]);
  const canAlert=currentSession&&connected&&ownReady&&!checking;
  const eligible=(item:{trade_id:string;state:Trade["state"]})=>projection.confirmed(item.trade_id,item.state);
  const reminders=useMemo(()=>canAlert?queue.reminders.filter(eligible):[],[queue,canAlert,projection]);
  const deadlines=useMemo(()=>canAlert?queue.deadlines.filter(eligible):undefined,[queue,canAlert,projection]);
  const updates = useTradeUpdates(updatesEnabled?actor:undefined,chatVisible?selected?.id:undefined,
    currentSession?trades:[],canAlert,reminders,deadlines);
  const offersError=openingError||publicError||readWarnings?.publicError||"";
  const savedError=privateError||(checking?"":grantError);
  return {
    updates,
    caseReply:updates.recent.find(row=>row.trade_id===selected?.id&&tradeUpdateTarget(row.action)==="case")?.seq,
    readSavedTrade:(event:TradeDestination)=>{
      if(accountScope.current!==scope||!privateReader.current)return Promise.reject(new Error("Wallet session changed."));
      return privateReader.current.open(event);
    },
    session,
    activityTrades,
    listings:actor&&previousActor.current===actor?listings:[],
    trades:queue.trades,
    priorities:queue.priorities,
    history:queue.history,
    pages,
    pendingAvailability,
    listingAvailable:book.available,
    ownReady:currentSession&&ownReady,
    openingTrade,
    ownActor,
    rememberActor:(id:string,persona:string)=>{if(alive.current&&accountScope.current===scope&&actors.current.get(id)!==persona){actors.current.set(id,persona);showActors(n=>n+1);observeLoaded(id);}},
    more:(scope:Scope)=>pageReader.current?.(scope),
    selected:scoped?selected:undefined,
    selectedReceivedAt:selected?projection.receivedAt(selected):0,
    selectedConfirmed:!!selected&&canAlert&&projection.confirmed(selected.id,selected.state,selected.revision),
    select:(trade:Trade)=>{
      if(!alive.current||accountScope.current!==scope)return;
      const chosen=projection.choose(trade);
      setSelected(chosen);
      if(closedTrade(chosen)&&!chosen.details)void detailReader.current?.(chosen);
    },
    error:authenticationError||publicError||savedError||streamError||offersError||readWarnings?.privateError||"",
    publicError:offersError,
    privateError:savedError||readWarnings?.privateError||"",
    connectionError:authenticationError||streamError,
    connected:currentSession&&connected,
    ready:currentSession&&ready,
    checking:currentSession&&checking,
    upsert,
    chatRevision:scoped&&chatUpdate?.id===selected?.id?chatUpdate?.revision??0:0,
    reconnect: () => setReconnect((n) => n + 1),
  };
}
