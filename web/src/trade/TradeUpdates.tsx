import {useEffect,useEffectEvent,useId,useLayoutEffect,useRef,useState} from "react";
import {Bell, Inbox, X} from "lucide-react";
import {Button,positionPopover} from "../ui/controls";
import {newerSequence,presentTradeUpdate,type TradeUpdate,type TradeUpdatePage} from "./update-view";

type Props = {
  recent:TradeUpdate[];
  cues:TradeUpdate[];
  hasUnread:boolean;
  unread:(event:TradeUpdate)=>boolean;
  history:(before?:string)=>Promise<TradeUpdatePage>;
  historyVersion?:number;
  requestNotifications?:()=>Promise<NotificationPermission>;
  onOpen:(event:TradeUpdate,current:()=>boolean)=>Promise<void>;
  dismiss:()=>void;
  error?:string;
};

const time=new Intl.DateTimeFormat(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});

function BrowserPermission({request}:{request:()=>Promise<NotificationPermission>}){
  const [asking,setAsking]=useState(false);
  const [result,setResult]=useState<NotificationPermission>();
  if(result==="granted")return <p className="caption" role="status">Browser notifications are on for this site.</p>;
  if(result==="denied")return <p className="caption" role="status">Notifications are blocked. Updates will still appear here.</p>;
  if(Notification.permission!=="default")return null;
  async function allow(){
    setAsking(true);
    try{setResult(await request());}
    catch{setResult("denied");}
    finally{setAsking(false);}
  }
  return <div className="trade-notification-permission">
    <Button variant="quiet" disabled={asking} onClick={allow}><Bell size={16} aria-hidden="true"/>Allow browser notifications</Button>
    <span className="caption">Get important alerts while this tab is open and your wallet is unlocked.</span>
  </div>;
}

export function TradeUpdates({recent,cues,hasUnread,unread,history,historyVersion,requestNotifications,onOpen,dismiss,error}:Props){
  const id=useId(),trigger=useRef<HTMLButtonElement>(null),panel=useRef<HTMLDivElement>(null),heading=useRef<HTMLHeadingElement>(null);
  const [open,setOpen]=useState(false);
  const [page,setPage]=useState<TradeUpdatePage>();
  const [before,setBefore]=useState<string>();
  const [loading,setLoading]=useState(false);
  const [problem,setProblem]=useState("");
  const [opening,setOpening]=useState(false);
  const [blocked,setBlocked]=useState(false);
  const [noticeFocused,setNoticeFocused]=useState(false);
  const lifetime=useRef(0),pageRequest=useRef(0);
  const requestedVersion=useRef(historyVersion);

  useLayoutEffect(()=>()=>{lifetime.current++;pageRequest.current++;},[]);
  useEffect(()=>{
    // The OS can only open the inbox. A tap never selects a trade, dismisses
    // a wallet prompt or changes read positions.
    const showInbox=()=>{
      if(!document.querySelector("dialog[open]"))panel.current?.showPopover();
    };
    window.addEventListener("arket-open-updates",showInbox);
    return ()=>window.removeEventListener("arket-open-updates",showInbox);
  },[]);
  useLayoutEffect(()=>{
    if(!open)return;
    const position=()=>positionPopover(trigger.current,panel.current);
    const observer=new ResizeObserver(position);
    if(panel.current)observer.observe(panel.current);
    position();
    window.addEventListener("resize",position);
    return ()=>{window.removeEventListener("resize",position);observer.disconnect();};
  },[open]);
  useEffect(()=>{
    const sync=()=>setBlocked(!!document.querySelector("dialog[open]"));
    sync();
    document.addEventListener("toggle",sync,true);
    return ()=>document.removeEventListener("toggle",sync,true);
  },[]);
  useEffect(()=>{
    if(!cues.length){setNoticeFocused(false);return;}
    if(open||blocked||noticeFocused)return;
    const timer=setTimeout(dismiss,6500);
    return ()=>clearTimeout(timer);
  },[cues,open,blocked,noticeFocused]);

  async function load(cursor?:string){
    const request=++pageRequest.current;
    requestedVersion.current=historyVersion;
    setLoading(true);setProblem("");
    try{
      const result=await history(cursor);
      if(pageRequest.current!==request)return;
      setBefore(cursor);setPage(result);
      if(cursor||before){
        panel.current?.scrollTo({top:0});
        heading.current?.focus({preventScroll:true});
      }
    }catch{
      if(pageRequest.current===request)setProblem("Could not load trade updates.");
    }finally{
      if(pageRequest.current===request)setLoading(false);
    }
  }
  const refresh=useEffectEvent(()=>void load());
  useEffect(()=>{
    if(!open||before||loading||requestedVersion.current===historyVersion)return;
    const timer=setTimeout(refresh,150);
    return ()=>clearTimeout(timer);
  },[open,before,loading,historyVersion]);
  async function show(row:TradeUpdate){
    if(opening)return;
    const generation=++lifetime.current;
    const current=()=>generation===lifetime.current&&(!open||!!panel.current?.matches(":popover-open"));
    setOpening(true);setProblem("");
    try{
      await onOpen(row,current);
      if(current()){panel.current?.hidePopover();dismiss();}
    }catch{
      if(current())setProblem("Could not open this trade. Try again.");
    }finally{
      if(current())setOpening(false);
    }
  }

  const first=!before;
  const latest=first?new Map(recent.map(event=>[event.seq,event])):new Map<string,TradeUpdate>();
  for(const event of page?.updates??[])latest.set(event.seq,event);
  const sorted=[...latest.values()].sort((a,b)=>newerSequence(a.seq,b.seq)?-1:1);
  const rows=sorted.slice(0,30);
  const next=sorted.length>rows.length?rows.at(-1)?.seq:page?.next;
  const single=cues.length===1?cues[0]:undefined;
  const notice=single?presentTradeUpdate(single).title:cues.length
    ?cues.length>=30?"New trade updates":`${cues.length} trade updates`:"";
  const showNotice=!!notice&&!blocked&&!open;
  return <>
    <Button ref={trigger} variant="quiet" className="icon-button trade-updates-trigger"
      aria-label={hasUnread?"Trade updates, unread":"Trade updates"} aria-expanded={open}
      aria-controls={id} aria-haspopup="dialog" popoverTarget={id}>
      <Inbox aria-hidden="true"/>{hasUnread&&<span className="trade-update-dot" aria-hidden="true"/>}
    </Button>
    <div ref={panel} id={id} className="backup-popover trade-updates-panel" popover="auto"
      role="dialog" aria-labelledby={id+"-title"}
      onToggle={event=>{
        const shown=event.newState==="open";
        setOpen(shown);
        if(shown){dismiss();heading.current?.focus({preventScroll:true});void load();}
        else{
          lifetime.current++;pageRequest.current++;
          setOpening(false);setLoading(false);setPage(undefined);setBefore(undefined);setProblem("");
          if(panel.current?.contains(document.activeElement))trigger.current?.focus();
        }
      }}>
      <header className="trade-updates-heading">
        <h2 ref={heading} id={id+"-title"} tabIndex={-1}>Trade updates</h2>
        <Button variant="quiet" className="icon-button" aria-label="Close trade updates" onClick={()=>panel.current?.hidePopover()}><X aria-hidden="true"/></Button>
      </header>
      {open&&requestNotifications&&<BrowserPermission request={requestNotifications}/>}
      {(problem||error)&&<p role="status" className="caption">{problem||error}</p>}
      {loading&&<p role="status" className="caption">Loading trade updates…</p>}
      {!loading&&!rows.length&&!problem&&<p className="caption">No trade updates yet.</p>}
      {rows.length>0&&<ul className="trade-updates-list" aria-busy={loading}>
        {rows.map(row=><li key={row.seq}>
          <button className="trade-update-row" aria-disabled={opening} onClick={()=>void show(row)}>
            <span className="trade-update-marker">{unread(row)&&<><span className="trade-update-dot" aria-hidden="true"/><span className="sr-only">Unread. </span></>}</span>
            <span><strong>{presentTradeUpdate(row).title}</strong>
              <small>Trade {row.trade_id.slice(-6)} <span aria-hidden="true">·</span> <time dateTime={row.occurred_at}>{time.format(new Date(row.occurred_at))}</time></small></span>
          </button>
        </li>)}
      </ul>}
      <footer className="trade-updates-footer">
        <Button variant="quiet" disabled={loading||opening} onClick={()=>void load()}>{before?"Latest updates":problem?"Try again":"Refresh"}</Button>
        {next&&<Button variant="quiet" disabled={loading||opening} onClick={()=>void load(next)}>Earlier updates</Button>}
      </footer>
    </div>
    <span className="sr-only" role="status" aria-atomic="true">{showNotice?notice:""}</span>
    {showNotice&&<aside className="trade-update-notice" aria-label="New trade update"
      onFocus={()=>setNoticeFocused(true)} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))setNoticeFocused(false);}}>
      <div><strong>{notice}</strong>
        {single?<Button variant="quiet" aria-disabled={opening} onClick={()=>void show(single)}>Open trade</Button>
          :<Button variant="quiet" onClick={()=>panel.current?.showPopover()}>View updates</Button>}
        {problem&&!open&&<p className="caption">{problem}</p>}
      </div>
      <Button variant="quiet" className="icon-button" aria-label="Dismiss trade update"
        onClick={()=>{setNoticeFocused(false);dismiss();if(document.activeElement?.closest(".trade-update-notice"))trigger.current?.focus();}}>
        <X aria-hidden="true"/>
      </Button>
    </aside>}
  </>;
}
