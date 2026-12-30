import {useEffect,useEffectEvent,useId,useState} from "react";
import {Activity,ArrowDownLeft,ArrowUpRight,Handshake,Home,Lock,Settings,ArrowLeftRight} from "lucide-react";
import {appVisible,installed} from "../installed";
import {keepRunning} from "../installed-settings";
import {Dialog} from "./controls";

type Page="Home"|"Market"|"Trades"|"Activity"|"Settings";
const actions=[
  ["Home",Home],["Market",ArrowLeftRight],["Trades",Handshake],["Activity",Activity],
  ["Send",ArrowUpRight,"Shift+S"],["Receive",ArrowDownLeft,"R"],["Settings",Settings,","],["Lock wallet",Lock,"L"],
] as const;
type Action=typeof actions[number][0];
const blocked=()=>!!document.querySelector("dialog[open],:popover-open");
const dispatch=(action:string)=>window.dispatchEvent(new Event("arket-"+action));

// Only mounted inside the packaged desktop window. The native menu and
// keyboard both enter the same actions. No shortcut ever approves a review.
export function DesktopActions({unlocked,attention,navigate}:{
  unlocked:boolean;attention:boolean;navigate:(page:Page)=>void;
}){
  const {enabled}=keepRunning.use();
  const [open,setOpen]=useState(false);
  const [search,setSearch]=useState("");
  const [index,setIndex]=useState(0);
  const id=useId();
  const rows=actions.filter(([name])=>name.toLowerCase().includes(search.trim().toLowerCase()));
  const selected=Math.min(index,rows.length-1);
  const badge=enabled&&unlocked&&attention;
  useEffect(()=>{
    let current=true;
    const unavailable=()=>{if(current&&enabled)keepRunning.set(false,"No system tray is available. Closing the window quits Arket.");};
    window.addEventListener("arket-tray-unavailable",unavailable);
    void installed!.invoke<boolean>("desktop_status",{enabled,attention:badge,unlocked}).then(ok=>{
      if(!ok)unavailable();
    }).catch(unavailable);
    return ()=>{current=false;window.removeEventListener("arket-tray-unavailable",unavailable);};
  },[enabled,badge,unlocked]);
  useEffect(()=>{if(!unlocked)setOpen(false);},[unlocked]);
  const command=useEffectEvent((event:Event)=>{
    if(!unlocked||!appVisible()||blocked())return;
    if(event.type==="arket-settings")navigate("Settings");
    else {setSearch("");setIndex(0);setOpen(true);}
  });
  useEffect(()=>{
    const events=["arket-commands","arket-settings"];
    // WebViews differ in which accelerator combinations reach the native menu.
    const key=(event:KeyboardEvent)=>{
      if(event.defaultPrevented||event.isComposing||event.altKey||!(event.metaKey||event.ctrlKey))return;
      const letter=event.key.toLowerCase();
      const action=event.shiftKey?(letter==="s"?"send":undefined):
        ({k:"commands",l:"lock",r:"receive",",":"settings"} as Record<string,string>)[letter];
      if(!action)return;
      event.preventDefault();
      if(!event.repeat)dispatch(action);
    };
    for(const event of events)window.addEventListener(event,command);
    window.addEventListener("keydown",key,true);
    return ()=>{
      for(const event of events)window.removeEventListener(event,command);
      window.removeEventListener("keydown",key,true);
    };
  },[]);
  function choose(action:Action){
    setOpen(false);
    if(action==="Lock wallet")dispatch("lock");
    else if(action==="Send"||action==="Receive"){
      requestAnimationFrame(()=>{if(!blocked())dispatch(action.toLowerCase());});
    }else navigate(action);
  }
  if(!open||!unlocked)return null;
  const prefix=/Mac/.test(navigator.platform)?"⌘":"Ctrl+";
  return <Dialog open title="Quick actions" onClose={()=>setOpen(false)}>
    <div className="quick-actions">
      <input type="search" role="combobox" aria-label="Find an action" placeholder="Find an action"
        aria-expanded="true" aria-controls={id} aria-autocomplete="list"
        aria-activedescendant={selected>=0?id+"-"+selected:undefined}
        value={search} onChange={event=>{setSearch(event.target.value);setIndex(0);}}
        onKeyDown={event=>{
          if(event.nativeEvent.isComposing)return;
          if(event.key==="Escape"){event.preventDefault();setOpen(false);return;}
          if(!rows.length)return;
          if(event.key==="Enter"){event.preventDefault();choose(rows[selected][0]);}
          if(event.key==="ArrowDown"||event.key==="ArrowUp"){
            event.preventDefault();
            const next=(selected+(event.key==="ArrowDown"?1:-1)+rows.length)%rows.length;
            setIndex(next);
            document.getElementById(id+"-"+next)?.scrollIntoView({block:"nearest"});
          }
        }}/>
      <div id={id} role="listbox" aria-label="Quick actions">
        {rows.map(([name,Icon,key],i)=><button key={name} id={id+"-"+i} type="button" role="option" aria-selected={selected===i}
          tabIndex={-1} onClick={()=>choose(name)}><Icon size={18} aria-hidden="true"/>{name}{key&&<kbd>{prefix}{key}</kbd>}</button>)}
      </div>
      {!rows.length&&<p role="status" className="caption">No matching action.</p>}
    </div>
  </Dialog>;
}
