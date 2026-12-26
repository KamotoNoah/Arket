import {useSyncExternalStore} from "react";
import {installed} from "../installed";

function subscribe(changed:()=>void){
  window.addEventListener("hashchange",changed);
  return ()=>window.removeEventListener("hashchange",changed);
}

// Keep the fragment through unlock. Never put a trade ID in an external
// URL or treat the link as permission to fetch a trade.
function current(){
  if(!installed)return location.hash==="#updates"?"updates":/^#trade\/([0-9a-f]{64})$/.exec(location.hash)?.[1];
}
export function useTradeLink(){
  return useSyncExternalStore(subscribe,current);
}
export function clearTradeLink(tag:string){
  if(tag!==current())return;
  const url=new URL(location.href);
  url.hash="";
  history.replaceState(history.state,"",url);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}
