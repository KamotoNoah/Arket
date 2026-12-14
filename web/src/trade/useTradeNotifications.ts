import {useEffect,useMemo,useRef} from "react";
import type {Trade} from "../protocol";
import {personaIcon} from "../ui/Persona";
import {tradePeople} from "./view";
import {tradeNotifications,type TradeNotice} from "./notifications";
import {browserNotifications} from "./browser-notifications";
import type {TradeUpdate} from "./update-view";

type Command=TradeNotice["kind"]|"prepare"|"stop"|"clear";
const shell=globalThis as typeof globalThis & {
  arketAndroidShell?:boolean;
  arketMobileShell?:boolean;
  __TAURI__?:{core:{invoke:(command:string,args:{kind:Command;portrait?:string})=>Promise<void>}};
};
const away=()=>document.visibilityState!=="visible"||!document.hasFocus();

async function icon(trade:Trade,event:TradeUpdate){
  const actor=event.viewer_role===trade.maker_role?trade.maker:trade.taker;
  const {own,peer}=tradePeople(trade,actor);
  if(!own||!peer)return;
  // A cold or unavailable portrait pack must never hold up an alert.
  let timeout:number|undefined;
  try{
    return await Promise.race([
      personaIcon(peer.appearance??peer.actor),
      new Promise<undefined>(resolve=>{timeout=window.setTimeout(resolve,500);}),
    ]);
  }catch{return;}
  finally{clearTimeout(timeout);}
}

export function useTradeNotifications(actor:string|undefined,trades:Trade[]){
  const latest=useRef(trades);
  latest.current=trades;
  const alerts=useMemo(()=>{
    // iOS also exposes an invoke shim, but has no background trade listener.
    const native=shell.__TAURI__?.core;
    if(!actor||shell.arketMobileShell)return;
    const browser=native?undefined:browserNotifications();
    if(!native&&!browser)return;
    const policy=tradeNotifications();
    let generation=0;
    const sendNative=async(kind:Command,portrait?:string)=>{
      try{await native?.invoke("trade_notification",{kind,portrait});}
      catch{/* Alerts are optional. The authenticated inbox remains the source of truth. */}
    };
    const clear=()=>{
      generation++;
      policy.foreground();
      if(browser)browser.clear();
      else void sendNative("clear");
    };
    const show=async({kind,event}:TradeNotice)=>{
      const ticket=++generation;
      const trade=event&&latest.current.find(row=>row.id===event.trade_id);
      const portrait=trade&&event?await icon(trade,event):undefined;
      if(ticket!==generation||!away())return;
      if(browser)await browser.show(kind,portrait).catch(()=>{});
      else await sendNative(kind,portrait);
    };
    return {
      browser,
      away:()=>browser&&!browser.granted()?document.visibilityState!=="visible":away(),
      start:policy.start,
      ingest(rows:TradeUpdate[],background:boolean){
        const notice=policy.ingest(rows,background&&(!browser||browser.granted()));
        if(notice==="clear")clear();
        else if(notice)void show(notice);
      },
      clear,
      prepare:()=>void sendNative("prepare"),
      stop:()=>{if(shell.arketAndroidShell)void sendNative("stop");},
    };
  },[actor]);

  const active=!!alerts&&!alerts.browser&&trades.some(trade=>!["draft","paused","completed","withdrawn","refunded","resolved"].includes(trade.state));
  useEffect(()=>{
    if(!alerts)return;
    const stopListening=alerts.browser?.listen();
    const foreground=()=>{if(!away())alerts.clear();};
    if(alerts.browser)window.addEventListener("pagehide",alerts.clear);
    window.addEventListener("focus",foreground);
    document.addEventListener("visibilitychange",foreground);
    foreground();
    return ()=>{
      window.removeEventListener("pagehide",alerts.clear);
      window.removeEventListener("focus",foreground);
      document.removeEventListener("visibilitychange",foreground);
      stopListening?.();
      alerts.clear();
    };
  },[alerts]);
  useEffect(()=>{
    if(!alerts||!active)return;
    const prepare=()=>{if(!away())alerts.prepare();};
    prepare();
    window.addEventListener("focus",prepare);
    document.addEventListener("visibilitychange",prepare);
    return ()=>{
      window.removeEventListener("focus",prepare);
      document.removeEventListener("visibilitychange",prepare);
      alerts.stop();
    };
  },[alerts,active]);
  return alerts;
}
