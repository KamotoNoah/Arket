import {APP_STORAGE} from "../deployment";
import {inactiveDraft} from "./catalog";
import {prioritizeTrades} from "./attention";
import { useCallback,useMemo,useEffect, useEffectEvent, useRef, useState } from "react";
import {
  request,
  RequestError,
  savedTradeFailure,
} from "./client";
import { all, rememberTrades, type TradeView } from "./storage";
import {POLICY,type Session,type Snapshot,type Trade} from "../protocol";
import {wallet} from "../wallet/client";
import type {WalletReply} from "../wallet/types";
import {closedTrade,mergeTrades} from "./view";
import {marketCompleteness,marketReads,tradeDetailReads,type ListingVersion,type TradeRead} from "./market-reads";
import {useTradeUpdates} from "./useTradeUpdates";
import type {TradeUpdate,TradeUpdatePage} from "./update-view";

type Scope="market"|"active"|"history";
type Page={next?:string;loaded:boolean;loading:boolean;error:string};
type ReadTarget = {kind:Exclude<TradeRead,"detail">;id:string} | {kind:"recent"} | {kind:"updateHeads";ids:string[]};
// Only the public snapshot/stream populates this display fallback. It does
// not seed live revision checks, authenticated pages, or take admission.
const publicCacheKey=`${APP_STORAGE}.public-listings`;
function savedPublicListings():Trade[]{
  try{
    const rows:unknown=JSON.parse(localStorage.getItem(publicCacheKey)??"null");
    if(Array.isArray(rows))return rows.filter(row=>row?.policy_id===POLICY&&row.state==="listed"&&typeof row.id==="string"&&
      typeof row.revision==="string"&&/^\d+$/.test(row.revision)&&!row.recipient_recovery&&!row.taker).slice(0,50);
  }catch{}
  return [];
}
function savePublicListings(rows:Trade[]){
  try{localStorage.setItem(publicCacheKey,JSON.stringify(rows.filter(row=>row.state==="listed"&&!row.recipient_recovery&&!row.taker).slice(0,50)));}catch{}
}
const initialPages=():Record<Scope,Page>=>({market:{loaded:false,loading:false,error:""},active:{loaded:false,loading:false,error:""},history:{loaded:false,loading:false,error:""}});

export function useMarket(actor?: string, recoveryRevision?: number, chatVisible=false, updatesEnabled=false, transportReady=true) {
  const [session, setSession] = useState<Session>();
  const [listings, setListings] = useState<Trade[]>([]);
  const publicDisplay=useRef<Trade[]|undefined>(undefined);
  const [savedListings,setSavedListings]=useState(savedPublicListings);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [selection, setSelected] = useState<Trade>();
  const selected=useMemo(()=>{
    if(!selection)return undefined;
    const owned=trades.find(row=>row.id===selection.id);
    return owned?mergeTrades([selection],[owned])[0]:selection;
  },[selection,trades]);
  const [error, setError] = useState("");
  const [authenticationError,setAuthenticationError]=useState("");
  const [publicError,setPublicError]=useState(""),[privateError,setPrivateError]=useState("");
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
  const readDetail = useMemo(() => tradeDetailReads(
    id => request<Trade>("trade", {id}),
    () => alive.current && accountScope.current === scope,
  ), [scope]);
  const previousActor=useRef<string|undefined>(undefined);
  const pageReader=useRef<((scope:Scope,reset?:boolean)=>Promise<void>)|undefined>(undefined);
  const detailReader=useRef<((trade:Trade)=>Promise<void>)|undefined>(undefined);
  // Completeness metadata belongs to this account's existing display projection;
  // summaries never satisfy a full read, and only one revision per ID is retained.
  const completenessRef=useRef<ReturnType<typeof marketCompleteness>>(undefined);
  const completeness=completenessRef.current??=marketCompleteness({
    notifyWorker:trade=>wallet.tradeObserved(trade),
    cacheWorker:trades=>wallet.cacheTrades(trades),
    opened:id=>setOpeningTrade(old=>old===id?undefined:old),
  });
  const {hasRevision,rememberDetails,rememberRecipientSummary,acceptListingVersion,acceptListings,snapshotListingVersions,mergeAcceptedListings,listingAvailable}=completeness;
  const visibleChat=useEffectEvent(()=>chatVisible&&session?.actor===actor?selected?.id:undefined);
  const refreshChat=(id:string)=>setChatUpdate(old=>({id,revision:(old?.revision??0)+1}));
  const views=useRef(new Map<string,TradeView>());
  const ownedIDs=useRef(new Set<string>());
  const receivedAt=useRef(new WeakMap<Trade,number>());
  const remember=(incoming:TradeView[])=>{
    const changed=incoming.filter(trade=>{
      const previous=views.current.get(trade.id);
      if(previous&&(BigInt(previous.revision)>BigInt(trade.revision)||previous.revision===trade.revision&&previous.state===trade.state))return false;
      views.current.set(trade.id,{id:trade.id,revision:trade.revision,state:trade.state});return true;
    });
    // Cache failure costs discovery work next time, never financial recovery.
    void rememberTrades(changed).catch(()=>{});
  };
  // Retry rejected notifications from the current projection without a read.
  const observeLoaded=useEffectEvent((id?:string)=>{
    if(!actor||session?.actor!==actor)return;
    for(const trade of trades)if((!id||trade.id===id)&&hasRevision("detail",trade.id,BigInt(trade.revision)))rememberDetails(trade);
  });
  const mergeListings=(incoming:Trade[],beforeSnapshot?:ReadonlyMap<string,ListingVersion>)=>{
    const accepted=acceptListings(incoming);
    if(beforeSnapshot||accepted.length)
      setListings(old=>mergeAcceptedListings(old,incoming,accepted,beforeSnapshot));
    return accepted;
  };
  const removeListing=(id:string,revision:string)=>{
    if(acceptListingVersion(id,BigInt(revision),false))
      setListings(old=>old.some(trade=>trade.id===id)?old.filter(trade=>trade.id!==id):old);
  };
  const admitTradeRead=(trade:Trade)=>{
    const alreadyLoaded=hasRevision("detail",trade.id,BigInt(trade.revision));
    rememberDetails(trade);
    if(alreadyLoaded)return false;
    receivedAt.current.set(trade,performance.now());
    ownedIDs.current.add(trade.id);
    return true;
  };
  const upsert = (trade: Trade) => {
    if (!alive.current || accountScope.current!==scope || !admitTradeRead(trade)) return;
    remember([trade]);
    setTrades(old=>mergeTrades(old,[trade]));
    if(trade.state==="listed")mergeListings([trade]);
    else removeListing(trade.id,trade.revision);
    setSelected(old=>old?.id===trade.id?mergeTrades([old],[trade])[0]:old);
  };
  useEffect(() => {
    pageReader.current=undefined;detailReader.current=undefined;setOwnReady(false);setChecking(!!actor);
    setPublicError("");setPrivateError("");setStreamError("");setAuthenticationError("");setError("");setConnected(false);
    const continuing=previousActor.current===actor;
    const pageState=continuing?{...pages}:initialPages();
    for(const key of ["market","active","history"] as const)pageState[key]={...pageState[key],loading:false};
    setPages({...pageState});
    const previousTrades=continuing?trades:[],previousSelected=continuing?selected:undefined;
    if(previousActor.current!==actor){
      previousActor.current=actor;actors.current.clear();completeness.clear();views.current.clear();ownedIDs.current.clear();
      publicDisplay.current=undefined;setSavedListings(savedPublicListings());
      setListings([]);setTrades([]);setSelected(undefined);setChatUpdate(undefined);setReady(false);setOpeningTrade(undefined);setPendingAvailability([]);
    }
    if (!actor) {
      alive.current = false;
      setSession(undefined);
      setReady(false);
      setConnected(false);
      setListings([]);
      setTrades([]);
      setSelected(undefined);
      setError("");
      return;
    }
    alive.current = true;
    let disposed = false;
    let stopStream:(()=>void)|undefined;
    const owned=ownedIDs.current;
    let priority=new Set<string>();
    let activeGrants=Promise.resolve(),grantTail=Promise.resolve();
    // One bounded grant path for foreground discovery and lazy history. Failures
    // belong to their identity; a closed trade cannot abort active loading.
    const grantBatch=(ids:string[])=>{
      const work=grantTail.then(()=>Promise.allSettled(ids.map(async id=>{
        if(disposed)throw new Error("Observer closed.");
        return wallet.authorizeTrade(id,actor);
      })));
      void work.then(results=>{
        if(disposed||accountScope.current!==scope)return;
        let changed=false;
        for(const [index,result] of results.entries()){
          const id=ids[index]!;
          if(result.status!=="fulfilled")continue;
          if(actors.current.get(id)!==result.value){
            actors.current.set(id,result.value);
            changed=true;
          }
          if(updatesEnabled&&!checkedUpdateHeads.has(id)){
            checkedUpdateHeads.add(id);
            pendingUpdateHeads.add(id);
          }
        }
        if(changed)showActors(n=>n+1);
        if(updatesEnabled)void checkUpdateHeads();
      });
      grantTail=work.then(()=>{});return work;
    };
    const grantHistory=async(ids:string[])=>{
      await activeGrants;
      let failed=0;
      for(let offset=0;offset<ids.length&&!disposed;offset+=4)
        failed+=(await grantBatch(ids.slice(offset,offset+4))).filter(result=>result.status==="rejected").length;
      return failed;
    };
    const current=()=>!disposed&&accountScope.current===scope;
    const reads=marketReads({current,
      failed:(key,error)=>{
        if(!key.startsWith("updates:"))setError(error instanceof Error?error.message:"Could not refresh this trade.");
        if(error instanceof RequestError&&error.status===401)setReconnect(n=>n+1);
        return !(error instanceof RequestError)||error.status===408||error.status===429||error.status>=500;
      },
      recovered:key=>{if(!key.startsWith("updates:"))setError("");},
    });
    // Only this observer's freshly authorized active page can suppress details.
    // Display caches and membership hints never establish a revision.
    let activeDetails=new Map<string,string>();
    const recentSnapshot=<T,>()=>request<T>("snapshot",{recent:true,known:activeDetails.size?Object.fromEntries(activeDetails):undefined});
    const refresh = <T>(target: ReadTarget, apply: (value: T) => void|Promise<void>, missing?:()=>void, revision?:bigint) => {
      const key=target.kind==="recent"?"recent":target.kind==="updateHeads"?"updates:"+target.ids.join(","):target.kind+":"+target.id;
      const satisfied=()=>target.kind!=="recent"&&target.kind!=="updateHeads"&&revision!==undefined&&hasRevision(target.kind,target.id,revision);
      return reads.refresh(key,{revision,satisfied,load:async()=>{
        try{
          const value=await (target.kind==="recent"?recentSnapshot<T>()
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
    const checkedUpdateHeads=new Set<string>(),pendingUpdateHeads=new Set<string>();
    let checkingUpdateHeads=false;
    const checkUpdateHeads=async()=>{
      if(checkingUpdateHeads)return;
      checkingUpdateHeads=true;
      try{
        while(!disposed&&pendingUpdateHeads.size){
          const ids=[...pendingUpdateHeads].slice(0,4);
          for(const id of ids)pendingUpdateHeads.delete(id);
          await refresh<TradeUpdatePage>({kind:"updateHeads",ids},page=>{
            if(accountScope.current!==scope)return;
            updates.grant(ids);
            updates.ingest(page.updates,"heads");
          });
        }
      }finally{checkingUpdateHeads=false;}
    };
    const pageWork=new Map<Scope,Promise<void>>();
    let currentActiveIDs=new Set<string>();
    const applyListings=(incoming:Trade[],beforeSnapshot?:ReadonlyMap<string,ListingVersion>)=>{
      const accepted=mergeListings(incoming,beforeSnapshot);
      if(!accepted.length)return;
      const byID=new Map(accepted.map(trade=>[trade.id,trade]));
      setSelected(old=>{
        const update=old&&byID.get(old.id);
        if(!old||!update||old.details&&old.revision===update.revision)return old;
        return mergeTrades([old],[update])[0];
      });
    };
    const listing=(trade:Trade)=>{
      applyListings([trade]);
      if(listingAvailable(trade.id)&&publicDisplay.current){
        const prior=publicDisplay.current.find(row=>row.id===trade.id);
        if(!prior||BigInt(prior.revision)<=BigInt(trade.revision)){
          publicDisplay.current=[trade,...publicDisplay.current.filter(row=>row.id!==trade.id)].slice(0,50);
          savePublicListings(publicDisplay.current);
        }
      }
    };
    const loadPage=(scope:Scope,reset=false):Promise<void>=>{
      const existing=pageWork.get(scope);if(existing)return existing;
      if(!reset&&pageState[scope].loaded&&!pageState[scope].next&&!pageState[scope].error)return Promise.resolve();
      const after=reset?undefined:pageState[scope].next;
      const history=scope==="history"?[...owned].sort().filter(id=>!after||id>after):[];
      const candidates=history.filter(id=>!priority.has(id)),historyIDs=candidates.slice(0,50);
      const through=candidates.length>50?historyIDs.at(-1):history.at(-1);
      const input={listed:scope==="market",history:scope==="history",...(after?{after}:{}),...(through?{through}:{})};
      pageState[scope]={...pageState[scope],loading:true,error:""};setPages({...pageState});
      const work=(async()=>{
        try{
          const failed=scope==="history"?await grantHistory(historyIDs):0;if(disposed)return;
          const snapshot=await request<Snapshot>("snapshot",input);if(disposed)return;
          if(snapshot.next&&(!snapshot.trades.length||snapshot.next!==snapshot.trades.at(-1)!.id||after&&snapshot.next<=after))throw new Error("The platform returned an invalid page boundary.");
          if(scope==="market")applyListings(snapshot.trades);
          else {
            for(const trade of snapshot.trades)owned.add(trade.id);
            remember(snapshot.trades);
            const fresh=scope==="active"&&reset;
            for(const trade of snapshot.trades)rememberDetails(trade);
            setTrades(old=>mergeTrades(old,snapshot.trades,fresh));
            if(scope==="active"){
              if(reset){
                currentActiveIDs=new Set(snapshot.trades.map(value=>value.id));
                activeDetails=new Map(snapshot.trades.filter(t=>t.details).slice(0,50).map(t=>[t.id,t.revision]));
              }
              setSelected(old=>old?mergeTrades([old],snapshot.trades.filter(value=>value.id===old.id),fresh)[0]:snapshot.trades.find(value=>!["draft","listed","paused"].includes(value.state))??snapshot.trades[0]);
            }
          }
          if(failed)throw new Error("Some history identities could not be authorized. Retry history; your active trades remain available.");
          const next=snapshot.next??(through&&[...owned].some(id=>id>through)?through:undefined);
          pageState[scope]={next,loaded:true,loading:false,error:""};
        }catch(error){
          if(disposed)return;
          pageState[scope]={...pageState[scope],loading:false,error:error instanceof Error?error.message:"Could not load these trades."};
          if(error instanceof RequestError&&error.status===401)setReconnect(n=>n+1);
        }finally{pageWork.delete(scope);if(!disposed)setPages({...pageState});}
      })();pageWork.set(scope,work);return work;
    };
    pageReader.current=loadPage;
    const refreshDetail=(id:string,revision?:bigint,apply=upsert)=>
      readDetail.observe(reads,completeness,current,id,revision,apply);
    detailReader.current=async trade=>{
      if(hasRevision("detail",trade.id,BigInt(trade.revision)))return;
      setOpeningTrade(trade.id);
      try{
        const [grant]=await grantBatch([trade.id]);if(disposed)return;
        if(grant.status==="rejected")throw grant.reason;
        await refreshDetail(trade.id,BigInt(trade.revision));
      }catch(error){if(!disposed)setError(error instanceof Error?error.message:"Could not authorize this trade.");}
      finally{if(!disposed)setOpeningTrade(old=>old===trade.id?undefined:old);}
    };
    const discoverRecipient=(id:string,revision?:bigint)=>refresh<Trade>({kind:"recipient",id},async summary=>{
      if(disposed)return;remember([summary]);
      let needsRecovery=false;
      if(closedTrade(summary)){
        const reply=await wallet.tradeObserved(summary);
        if(typeof reply.recipientRecoveryRequired!=="boolean")throw new Error("Recipient recovery could not be checked. Checking this saved trade again.");
        needsRecovery=reply.recipientRecoveryRequired;
      }
      if(disposed)return;
      if(!closedTrade(summary)||needsRecovery)await refreshDetail(id,BigInt(summary.revision),full=>{upsert(full);if(!closedTrade(full))setSelected(old=>old??full);});
      else {
        // This scope checked canonical local material, rather than treating a
        // terminal display row as acknowledgement. Fresh sessions check again.
        rememberRecipientSummary(id,BigInt(summary.revision));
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
      setTrades(old=>mergeTrades(old,cached));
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
        if (disposed) return;
        setSession(session);
        await Promise.all([openMarket(),openPrivate()]);
      }catch(error){if(current())setAuthenticationError(error instanceof Error?error.message:"Could not connect to the platform.");}
      finally{if(current())setChecking(false);}
    };
    async function openMarket(){
      const beforeSnapshot=snapshotListingVersions();
      pageState.market={...pageState.market,loading:true,error:""};setPages({...pageState});
      try{
        const market=await request<Snapshot>("snapshot",{listed:true});
        if(!current())return;
        applyListings(market.trades,beforeSnapshot);
        publicDisplay.current=market.trades.slice(0,50);savePublicListings(publicDisplay.current);setSavedListings([]);
        pageState.market={next:market.next,loaded:true,loading:false,error:""};setPages({...pageState});
        if(updatesEnabled)updates.start(market.cursor);
        let gap=continuing?previousSelected?.id:undefined,chatHint:string|undefined;
        let updateBatch:TradeUpdate[]=[];
        stopStream=wallet.watchMarket(market.cursor,change=>{
          if(disposed||accountScope.current!==scope)return;
          if(updatesEnabled&&change.update)updateBatch.push(change.update);
          if(change.kind==="listing_changed"||change.kind==="listing_removed"){
            const remove=()=>{
              removeListing(change.trade_id,change.revision);
              if(publicDisplay.current?.some(row=>row.id===change.trade_id&&BigInt(row.revision)<=BigInt(change.revision))){
                publicDisplay.current=publicDisplay.current.filter(row=>row.id!==change.trade_id||BigInt(row.revision)>BigInt(change.revision));
                savePublicListings(publicDisplay.current);
              }
            };
            if(change.kind==="listing_removed")remove();
            else if(change.listing?.id===change.trade_id&&change.listing.revision===change.revision&&
              change.listing.state==="listed"&&change.listing.listing_display&&!change.listing.details){
              if(!hasRevision("listing",change.trade_id,BigInt(change.revision)))listing(change.listing);
            }
            else void refresh<Trade>({kind:"listing",id:change.trade_id},listing,remove,BigInt(change.revision));
          }
          else if(change.kind==="chat_changed"){
            if(change.update?.action!=="case_reply"&&change.trade_id===visibleChat())chatHint=change.trade_id;
          }
          else {
            if(owned.has(change.trade_id)&&closedTrade(views.current.get(change.trade_id)??{state:"matched"})&&!hasRevision("detail",change.trade_id)){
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
          void refresh<Trade>({kind:"listing",id:previousSelected.id},listing,()=>removeListing(previousSelected.id,previousSelected.revision));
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
        for(const view of cached){const previous=views.current.get(view.id);if(!previous||BigInt(view.revision)>BigInt(previous.revision))views.current.set(view.id,view);}
        for(const id of membership.tradeIDs??[])owned.add(id);
        // Display hints cannot hide a pending command or financial operation.
        priority=new Set([...membership.pendingTradeIDs??[],
          ...(previousSelected&&!closedTrade(previousSelected)&&owned.has(previousSelected.id)?[previousSelected.id]:[]),
          ...[...owned].filter(id=>{const view=views.current.get(id);return view&&!closedTrade(view);})]);
        setReady(true);
        const failed=new Set<string>(),granted=new Set<string>(),ids=[...priority];
        const grantOwned=async(batch:string[])=>{
          const needed=batch.filter(id=>!granted.has(id));
          if(!needed.length)return;
          const results=await grantBatch(needed);
          results.forEach((result,i)=>{
            if(result.status==="rejected")failed.add(savedTradeFailure(result.reason));
            else granted.add(needed[i]);
          });
        };
        activeGrants=(async()=>{
          // Show the first authorized trades promptly, then reconcile the complete set.
          // This active pass never enumerates history. The bounded recent
          // projection below grants at most ten additional personas.
          for(let offset=0;offset<Math.max(1,ids.length)&&!disposed;offset+=4){
            await grantOwned(ids.slice(offset,offset+4));
            if(disposed)return;
            if(offset===0||offset+4>=ids.length){
              await loadPage("active",true);if(disposed)return;setOwnReady(true);
            }
          }
        })();
        await activeGrants;if(disposed)return;
        // One bounded recent read uses the existing encrypted-account binding.
        // Grant only these ten personas; Home never enumerates history pages.
        await refresh<Snapshot>({kind:"recent"},async recent=>{
          const failed=await grantHistory(recent.trades.map(trade=>trade.id).filter(id=>!granted.has(id)));if(disposed)return;
          const fresh=recent.trades.filter(trade=>{
            if(trade.details)return admitTradeRead(trade);
            if(!hasRevision("detail",trade.id,BigInt(trade.revision)))throw new Error("Missing recent trade details.");
            return false;
          });
          if(fresh.length){
            remember(fresh);
            setTrades(old=>mergeTrades(old,fresh));
          }
          if(failed)throw new Error("Some recent trades could not be opened. Checking their saved identities again.");
        });

        // A trade can finish while the observer reconnects. An active-only
        // snapshot cannot prove what happened to a previously loaded row that
        // disappeared; refresh just those known entities, not completed history.
        const missing=new Map<string,bigint>();
        for(const trade of previousTrades)if(!closedTrade(trade)&&!currentActiveIDs.has(trade.id))
          missing.set(trade.id,BigInt(trade.revision)+1n);
        for(const id of membership.pendingTradeIDs??[])if(!currentActiveIDs.has(id)&&!missing.has(id))missing.set(id,0n);
        const targets=[...missing];
        for(let offset=0;offset<targets.length&&!disposed;offset+=4)
          await Promise.all(targets.slice(offset,offset+4).map(([id,revision])=>refreshDetail(id,revision)));
        if(disposed)return;
        // Every membership can owe recipient material, independently of its
        // display cache or outgoing operations. Bounded authenticated summaries
        // supply exact locators; the worker checks durable journal admission.
        const unknown=[...owned].filter(id=>
          !currentActiveIDs.has(id)&&!hasRevision("detail",id)&&!hasRevision("recipient",id));
        for(let offset=0;offset<unknown.length&&!disposed;offset+=4){
          const batch=unknown.slice(offset,offset+4);
          await grantOwned(batch);if(disposed)return;
          await Promise.all(batch.filter(id=>granted.has(id)).map(id=>discoverRecipient(id)));
        }
        if(current()&&failed.size)setPrivateError("Some saved trades couldn’t be loaded. " + [...failed].join(" ") + " This is separate from wallet spending permission.");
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
  const selectedListing=chatVisible&&selected?.listing_display&&!selected.details?selected:undefined;
  useEffect(()=>{
    if(!selectedListing||!actor||session?.actor!==actor)return;
    let live=true;
    const {id,revision}=selectedListing;
    setOpeningTrade(id);
    void request<Trade>("listing",{id}).then(full=>{
      if(!live)return;
      if(full.id!==id||full.state!=="listed"||BigInt(full.revision)<BigInt(revision))throw new Error("Offer changed. Open its latest listing.");
      setSelected(old=>old?.id===id?mergeTrades([old],[full])[0]:old);
    }).catch(error=>{
      if(!live)return;
      if(error instanceof RequestError&&error.status===404)removeListing(id,revision);
      setError(error instanceof Error?error.message:"Could not open this offer.");
    }).finally(()=>{if(live)setOpeningTrade(old=>old===id?undefined:old);});
    return ()=>{live=false;setOpeningTrade(old=>old===id?undefined:old);};
  },[selectedListing,actor,session,reconnect]);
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
  const eligible=(item:{trade_id:string;state:Trade["state"]})=>{
    const row=views.current.get(item.trade_id);
    return row?.state===item.state&&hasRevision("detail",row.id,BigInt(row.revision));
  };
  const reminders=useMemo(()=>canAlert?queue.reminders.filter(eligible):[],[queue,canAlert,hasRevision]);
  const deadlines=useMemo(()=>canAlert?queue.deadlines.filter(eligible):undefined,[queue,canAlert,hasRevision]);
  const updates = useTradeUpdates(updatesEnabled?actor:undefined,chatVisible?selected?.id:undefined,
    currentSession?trades:[],canAlert,reminders,deadlines);
  return {
    updates,
    readSavedTrade:async(id:string,through?:string)=>{
      const known=trades.find(trade=>trade.id===id);
      return readDetail.open(id,known,through,upsert);
    },
    session,
    activityTrades,
    listings:actor&&!pages.market.loaded?mergeTrades(savedListings,listings):listings,
    trades:queue.trades,
    priorities:queue.priorities,
    history:queue.history,
    pages,
    pendingAvailability,
    listingAvailable:(id:string)=>pages.market.loaded&&listingAvailable(id),
    ownReady:currentSession&&ownReady,
    openingTrade,
    ownActor,
    rememberActor:(id:string,persona:string)=>{if(alive.current&&accountScope.current===scope&&actors.current.get(id)!==persona){actors.current.set(id,persona);showActors(n=>n+1);observeLoaded(id);}},
    more:(scope:Scope)=>pageReader.current?.(scope),
    selected:scoped?selected:undefined,
    selectedReceivedAt:selected?receivedAt.current.get(selected)??0:0,
    selectedConfirmed:!!selected&&canAlert&&views.current.get(selected.id)?.revision===selected.revision&&
      eligible({trade_id:selected.id,state:selected.state}),
    select:(trade:Trade)=>{
      if(!alive.current||accountScope.current!==scope)return;
      const known=trades.find(value=>value.id===trade.id),chosen=mergeTrades([trade],known?[known]:[])[0];
      setSelected(chosen);
      if(closedTrade(chosen)&&!chosen.details)void detailReader.current?.(chosen);
    },
    error:authenticationError||publicError||privateError||streamError||error,
    publicError:publicError||error,
    privateError:privateError||error,
    connectionError:authenticationError||streamError,
    connected:currentSession&&connected,
    ready:currentSession&&ready,
    checking:currentSession&&checking,
    upsert,
    chatRevision:scoped&&chatUpdate?.id===selected?.id?chatUpdate?.revision??0:0,
    reconnect: () => setReconnect((n) => n + 1),
  };
}
