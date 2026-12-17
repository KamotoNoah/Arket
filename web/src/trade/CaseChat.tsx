import {useEffect,useId,useLayoutEffect,useRef,useState} from "react";
import {ArrowDown,ChevronDown,LockKeyhole,SendHorizontal} from "lucide-react";
import type {CaseChatEntry,CaseChatPage} from "../wallet/types";
import {appVisible} from "../installed";
import {Button} from "../ui/controls";

type Outgoing = {id:string;text:string};
type ThreadProps = {
  recipient:"arbiter"|"buyer"|"seller";
  active:boolean;
  closed:boolean;
  exchange:(after?:string,message?:Outgoing)=>Promise<CaseChatPage>;
  // The operator's case status read covers both participants. A trader can
  // only read their own thread and uses its cursor directly.
  head?:string;
  reply?:string;
  onHead?:(id:string)=>void;
  onRead?:(id:string)=>void;
  onSending?:(sending:boolean)=>void;
};
const bytes=new TextEncoder();
const stamp=new Intl.DateTimeFormat(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});

// Mount one instance per dispute and recipient. Switching operator tabs removes
// the previous transcript from the DOM but leaves its own draft in this instance.
export function CaseThread(props:ThreadProps){
  const {recipient,active,closed,head}=props;
  const trader=recipient==="arbiter";
  const own=trader?"trader":"arbiter";
  const label=trader?"Arbiter":recipient==="buyer"?"Buyer":"Seller";
  const [rows,setRows]=useState<CaseChatEntry[]>([]);
  const [loaded,setLoaded]=useState(false);
  const [ended,setEnded]=useState(false);
  const [draft,setDraft]=useState("");
  const [sending,setSending]=useState(false);
  const [sendError,setSendError]=useState("");
  const [readError,setReadError]=useState("");
  const [newBelow,setNewBelow]=useState(false);
  const [offline,setOffline]=useState(()=>!navigator.onLine);
  const pending=useRef<Outgoing|undefined>(undefined);
  const writing=useRef(false),reading=useRef(false);
  const live=useRef(false),request=useRef(0),cursor=useRef<string|undefined>(undefined);
  const current=useRef(props);
  const log=useRef<HTMLDivElement>(null),atBottom=useRef(true);
  const queued=useRef(false);
  const hint=useId();
  const locked=closed||ended;
  const length=bytes.encode(draft).length;
  const invalid=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]/u.test(draft);
  const full=rows.filter(row=>row.author===own).length>=100;
  const canSend=loaded&&!locked&&!sending&&!offline&&!full&&!!draft.trim()&&!invalid&&length<=2000;
  useLayoutEffect(()=>{current.current=props;});
  useLayoutEffect(()=>{
    live.current=true;
    return ()=>{live.current=false;request.current++;reading.current=false;};
  },[]);

  function received(page:CaseChatPage){
    setLoaded(true);
    setReadError("");
    if(page.closed)setEnded(true);
    if(!page.messages.length)return;
    const outgoing=pending.current;
    if(outgoing&&page.messages.some(m=>m.id===outgoing.id&&m.author===own&&m.text===outgoing.text)){
      pending.current=undefined;
      setSendError("");
      setDraft("");
      atBottom.current=true;
    }
    // A status poll may already have announced a newer tail. Only
    // advance from a known cursor or a page containing that announcement.
    const announced=current.current.head;
    const last=page.messages.at(-1)!.id;
    if(!announced||announced===cursor.current||page.messages.some(row=>row.id===announced))
      current.current.onHead?.(last);
    cursor.current=last;
    setRows(previous=>{
      const seen=new Set(previous.map(row=>row.id));
      return previous.concat(page.messages.filter(row=>!seen.has(row.id)));
    });
  }
  async function refresh(){
    if(!current.current.active||writing.current||!appVisible()||!navigator.onLine)return;
    if(reading.current){queued.current=true;return;}
    const ticket=++request.current;
    reading.current=true;
    try{
      const page=await current.current.exchange(cursor.current);
      if(live.current&&ticket===request.current)received(page);
    }catch{
      if(live.current&&ticket===request.current)setReadError("Couldn’t refresh messages.");
    }finally{
      if(ticket===request.current){
        reading.current=false;
        if(queued.current){queued.current=false;void refresh();}
      }
    }
  }
  useEffect(()=>{
    // The server's closed page includes the final messages. A ruling in
    // the trade view alone still needs one last read of the private thread.
    if(!active||ended)return;
    const wake=()=>{setOffline(!navigator.onLine);void refresh();};
    wake();
    const timer=trader&&!locked?setInterval(()=>void refresh(),6000):undefined;
    const events=["visibilitychange","arket-visibility","online","offline"];
    for(const event of events)window.addEventListener(event,wake);
    return ()=>{
      clearInterval(timer);
      for(const event of events)window.removeEventListener(event,wake);
    };
  },[active,locked,ended,trader,head,props.reply]);

  async function send(){
    if(!canSend||writing.current)return;
    const message=pending.current??{id:crypto.randomUUID(),text:draft};
    pending.current=message;
    writing.current=true;
    // A write returns the complete tail from the last confirmed cursor. An
    // older poll must never overwrite it, including after a delayed reply.
    const ticket=++request.current;
    reading.current=false;queued.current=false;
    setSending(true);setSendError("");props.onSending?.(true);
    try{
      const page=await props.exchange(cursor.current,message);
      if(!live.current||ticket!==request.current)return;
      received(page);
      if(pending.current)throw new Error("Message delivery is unconfirmed.");
    }catch{
      if(live.current&&ticket===request.current)setSendError("Delivery unconfirmed. Retry to check this message.");
    }finally{
      if(live.current&&ticket===request.current){
        writing.current=false;
        setSending(false);current.current.onSending?.(false);
        void refresh();
      }
    }
  }
  function latest(){
    if(!log.current)return;
    log.current.scrollTop=log.current.scrollHeight;
    atBottom.current=true;
    setNewBelow(false);
    if(cursor.current)current.current.onRead?.(cursor.current);
  }
  useLayoutEffect(()=>{
    if(!active||!rows.length)return;
    if(atBottom.current)latest();else setNewBelow(true);
  },[rows,active]);
  if(!active)return null;
  const hintText=invalid?"Remove unsupported characters.":length>2000?"Message is too long. Shorten it to 2,000 bytes.":
    length>=1600?`${length.toLocaleString()} / 2,000 bytes`:trader?"Keep your recovery phrase and password private.":"";
  return <div className="case-thread">
    {rows.length>0&&<div className="case-log" role="log" aria-label={`Messages with the ${recipient}`} tabIndex={0}
      aria-relevant="additions" ref={log} onScroll={({currentTarget:list})=>{
        atBottom.current=list.scrollHeight-list.clientHeight-list.scrollTop<24;
        if(atBottom.current&&newBelow)latest();
      }}>
      {rows.map(row=><div key={row.id} className={`case-line${row.author===own?" is-own":""}`}>
        <div><strong>{row.author===own?"You":label}</strong>
          <time dateTime={row.createdAt} title={new Date(row.createdAt).toLocaleString()}>{stamp.format(new Date(row.createdAt))}</time>
        </div>
        <p dir="auto">{row.text}</p>
      </div>)}
    </div>}
    {newBelow&&<Button variant="quiet" onClick={latest}><ArrowDown size={16} aria-hidden="true"/>New messages</Button>}
    {offline&&!ended?<p role="status">You’re offline. Messages will refresh when you reconnect.</p>:
      readError?<div className="case-retry" role="status">{readError}<Button variant="quiet" onClick={()=>void refresh()}>Retry</Button></div>:
      !loaded?<p role="status">Loading messages…</p>:
      !rows.length&&(locked||!trader)&&<p>{locked?"No messages in this thread.":`No messages with the ${recipient} yet.`}</p>}
    {locked?<p className="caption">Read-only · The arbiter has issued a ruling.</p>:
      full?<p role="status">You’ve sent the maximum of 100 messages in this thread.</p>:
      <form className="case-compose" onSubmit={event=>{event.preventDefault();void send();}}>
        <textarea aria-label={`Message the ${recipient}`} placeholder={`Message the ${recipient}…`}
          aria-describedby={hintText?hint:undefined} aria-invalid={invalid||length>2000||undefined}
          rows={1} dir="auto" value={draft} readOnly={sending} autoComplete="off"
          onChange={e=>{setDraft(e.target.value);pending.current=undefined;setSendError("");}}
          onKeyDown={event=>{
            if(event.key==="Enter"&&(event.ctrlKey||event.metaKey)&&!event.nativeEvent.isComposing){
              event.preventDefault();void send();
            }
          }}/>
        <Button type="submit" variant="secondary" disabled={!canSend} aria-label={sendError?"Retry message":"Send message"}>
          <SendHorizontal aria-hidden="true" size={18}/>{sending?"Sending…":sendError?"Retry":"Send"}
        </Button>
        {hintText&&<small id={hint} className={invalid||length>2000?"is-error":""}>{hintText}</small>}
        {sendError&&<p role="alert">{sendError}</p>}
      </form>}
  </div>;
}

export function ArbiterChat({active,closed,exchange,reply,statementDue,canWait}:
  Pick<ThreadProps,"active"|"closed"|"exchange"|"reply">&{statementDue:boolean;canWait:boolean}){
  const [expanded,setExpanded]=useState(true);
  const [seen,setSeen]=useState(reply);
  useEffect(()=>{if(active&&expanded&&reply)setSeen(reply);},[active,expanded,reply]);
  return <section className="case-chat" aria-label="Arbiter chat">
    <details open={expanded} onToggle={e=>setExpanded(e.currentTarget.open)}>
      <summary><LockKeyhole size={16} aria-hidden="true"/>Arbiter chat
        {!expanded&&reply&&reply!==seen&&<small role="status">New reply</small>}
        <ChevronDown size={17} aria-hidden="true"/></summary>
      <p className="case-privacy">{closed?"The other trader can’t see this conversation.":<>
        You can chat privately with the arbiter. Keep your messages concise and to the point.
        {statementDue&&" Messages here don’t count as your statement."}
        {canWait&&" Replies may take time. You can close the app while you wait."}
      </>}</p>
      <CaseThread recipient="arbiter" reply={reply} active={active&&expanded} closed={closed} exchange={exchange}/>
    </details>
  </section>;
}
