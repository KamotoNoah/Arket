import {useSyncExternalStore} from "react";
import {APP_STORAGE} from "./deployment";
import {desktopShell,installed} from "./installed";

// Installation preferences confer no wallet authorization. A missing tray
// or inaccessible storage must not leave the window hidden on close.
function option(key:string,available:boolean){
  const storageKey=APP_STORAGE+"."+key;
  const listeners=new Set<()=>void>();
  let enabled=false;
  if(available)try{enabled=localStorage.getItem(storageKey)==="true";}catch{}
  let state={enabled,error:""};
  const snapshot=()=>state;
  const listen=(notify:()=>void)=>{listeners.add(notify);return ()=>{listeners.delete(notify);};};
  function set(enabled:boolean,error=""){
    if(!available)return;
    try{localStorage.setItem(storageKey,String(enabled));}
    catch{error="This preference applies until you quit Arket.";}
    state={enabled,error};
    for(const notify of listeners)notify();
  }
  return {
    get:()=>state.enabled,
    use:()=>useSyncExternalStore(listen,snapshot),
    set,
  };
}
export const discreetAlerts=option("discreet-alerts",!!installed);
export const keepRunning=option("keep-running",desktopShell);
