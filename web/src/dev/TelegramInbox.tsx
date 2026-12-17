import {useEffect,useState} from "react";
import {Button,Dialog,Field} from "../ui/controls";
import {AlertChoices} from "../wallet/AlertChoices";
import type {TelegramPreferences} from "../wallet/telegram";
import type {LabSelection,TraderRole} from "./trade-scenes";
import {command,deliver,labEventName,newInboxes,sceneEvent,type LabEvent,type BotCommand} from "./telegram-lab";

function Settings({preferences,save,close}:{
  preferences:TelegramPreferences;save:(next:TelegramPreferences)=>void;close:()=>void;
}){
  const [draft,setDraft]=useState(preferences);
  const missing=draft.offers&&!draft.rules.length;
  return <Dialog open title="Alert settings" onClose={close} footer={<div className="telegram-actions">
    <Button variant="quiet" onClick={close}>Cancel</Button>
    <Button variant="primary" disabled={missing} onClick={()=>save(draft)}>Save changes</Button>
  </div>}>
    <div className="telegram-settings">
      <AlertChoices preferences={draft} disabled={false} onChange={setDraft}/>
      {missing&&<p role="status">Add a filter to receive offer alerts.</p>}
    </div>
  </Dialog>;
}

const roles={buyer:"Buyer",seller:"Seller"} as const;
const time=new Intl.DateTimeFormat(undefined,{hour:"2-digit",minute:"2-digit",second:"2-digit"});
export function TelegramInbox({selection:{viewer,maker,surface,scene},open}:{selection:LabSelection;open:boolean}){
  const [boxes,setBoxes]=useState(newInboxes);
  const [role,setRole]=useState<TraderRole>(viewer);
  const [editing,setEditing]=useState(false);
  const [code,setCode]=useState("");
  const chat=boxes[role],prefs=chat.preferences;
  useEffect(()=>{
    function handle(event:Event){
      if(!(event.target instanceof HTMLIFrameElement))return;
      const detail=(event as CustomEvent<LabEvent>).detail,at=Date.now();
      setBoxes(current=>deliver(current,detail,at));
    }
    window.addEventListener(labEventName,handle);
    return ()=>window.removeEventListener(labEventName,handle);
  },[]);
  useEffect(()=>{
    const event=sceneEvent(scene,maker,surface),at=Date.now();
    if(event)setBoxes(current=>deliver(current,event,at));
  },[scene,maker,surface]);

  function send(request:BotCommand){
    const at=Date.now();
    setBoxes(current=>({...current,[role]:command(current[role],request,at)}));
    setCode("");
  }

  return <section className="lab-inbox" aria-label="Telegram inbox" id="lab-inbox" hidden={!open}>
    <header><h2>Telegram inbox</h2><p>Local simulation · No messages leave this tab.</p></header>
    <div className="lab-inbox-tabs">
      {(["buyer","seller"] as const).map(key=><button type="button" key={key} aria-label={roles[key]+" inbox"}
        aria-pressed={key===role} onClick={()=>{setRole(key);setCode("");}}>
        {roles[key]} <span>{boxes[key].messages.length}</span>
      </button>)}
    </div>
    <div className="lab-inbox-tools">
      <span>{chat.linked?prefs.trades||prefs.offers?"Connected":"Alerts paused":chat.pairing?"Awaiting code":"Disconnected"}</span>
      {chat.linked?<Button variant="quiet" onClick={()=>setEditing(true)}>Alert settings</Button>:
        <Button onClick={()=>send({kind:"start",code:String(crypto.getRandomValues(new Uint32Array(1))[0]%1000000).padStart(6,"0")})}>
          {chat.pairing?"New code":"Connect"}</Button>}
    </div>
    {chat.pairing&&<form className="lab-inbox-code" onSubmit={event=>{event.preventDefault();send({kind:"confirm",code});}}>
      <Field label="Confirmation code"><input inputMode="numeric" placeholder="6 digits" value={code}
        onChange={event=>setCode(event.target.value.replace(/\D/g,"").slice(0,6))}/></Field>
      <Button type="submit" disabled={code.length!==6}>Enable alerts</Button>
    </form>}
    {chat.error&&!code&&<p role="alert">{chat.error}</p>}
    <div role="log" key={role} aria-label={roles[role]+" messages"} tabIndex={0}>
      {!chat.messages.length&&<p>{chat.linked?"Choose a trade state, act in the preview or send a test.":"Connect to receive simulated alerts."}</p>}
      {chat.messages.map(({text,at},i)=><article key={at+"-"+(chat.messages.length-i)}>
        <time dateTime={new Date(at).toISOString()}>{time.format(at)}</time>
        <p>{text}</p>
      </article>)}
    </div>
    <footer>
      {chat.linked&&<Button onClick={()=>send({kind:"test"})}>Send test</Button>}
      {(chat.linked||chat.pairing)&&<Button variant="quiet" onClick={()=>send({kind:"stop"})}>{chat.linked?"Disconnect":"Cancel"}</Button>}
      <Button variant="quiet" disabled={!chat.messages.length} onClick={()=>send({kind:"clear"})}>Clear messages</Button>
    </footer>
    {editing&&<Settings preferences={prefs} close={()=>setEditing(false)} save={preferences=>{send({kind:"save",preferences});setEditing(false);}}/>}
  </section>;
}
