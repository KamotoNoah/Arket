import {useEffect,useMemo,useRef,useState} from "react";
import type {Trade} from "../protocol";
import {appVisible,installed as native,mobileShell,desktopShell} from "../installed";
import {discreetAlerts} from "../installed-settings";
import {wallet,armTradeSync,keepingTradeSync,takeLockedInbox} from "../wallet/client";
import {installedReminders} from "./installed-reminders";
import {personaIcon} from "../ui/Persona";
import {tradePeople} from "./view";
import {tradeNotifications,type TradeNotice} from "./notifications";
import {browserNotifications,pushExpiry} from "./browser-notifications";
import {clearTradeLink,useTradeLink} from "./trade-link";
import {noticeTag,noticeTarget} from "./notice-target";
import type {TradeReminder} from "./attention";
import type {TradeCue,TradeUpdate} from "./update-view";

type Command=TradeNotice["kind"]|"private"|"prepare"|"stop"|"clear"|"activation"|"status"|"test"|"settings";
type AlertReply={tag?:string;status?:"enabled"|"blocked"|"sync_blocked"|"unknown"};
export const mobileAlerts=mobileShell&&native?
  (kind:"status"|"test"|"settings"|"prepare")=>native!.invoke<AlertReply>("trade_notification",{kind}):undefined;
const away=()=>!appVisible()||!document.hasFocus();

async function icon(trade:Trade,event:TradeUpdate){
  if(event.source==="platform")return;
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

export function useTradeNotifications(actor:string|undefined,trades:Trade[],ownedIDs:ReadonlySet<string>,ready:boolean,deadlines?:TradeReminder[]){
  const {enabled:discreet}=discreetAlerts.use();
  const plan=useMemo(()=>actor&&native?installedReminders(events=>native!.invoke<void>("sync_reminders",{events})):undefined,[actor]);
  const lastPlan=useRef<{plan:typeof plan;rows:TradeReminder[]}>(undefined);
  useEffect(()=>{
    if(!plan)return;
    if(deadlines)lastPlan.current={plan,rows:deadlines};
    const current=lastPlan.current;
    if(current?.plan===plan)void plan.update(current.rows,discreet);
  },[plan,deadlines,discreet]);
  useEffect(()=>{
    if(!plan)return;
    // A failed sync can recover after a settings change even without a new trade update.
    const retry=()=>{
      const current=lastPlan.current;
      if(appVisible()&&current?.plan===plan)void plan.update(current.rows,discreetAlerts.get());
    };
    window.addEventListener("arket-wake",retry);
    window.addEventListener("focus",retry);
    document.addEventListener("visibilitychange",retry);
    return ()=>{
      window.removeEventListener("arket-wake",retry);
      window.removeEventListener("focus",retry);
      document.removeEventListener("visibilitychange",retry);
      plan.stop();lastPlan.current=undefined;
    };
  },[plan]);
  const [tap,setTap]=useState<{owner:string;trade_id?:string;tag?:string}>();
  const pendingInbox=useRef(false);
  useEffect(()=>{
    if(!actor)setTap(undefined);
    else if(takeLockedInbox())setTap({owner:actor});
    if(!desktopShell)return;
    // A tray action always means the inbox, even if a notification for
    // a particular room arrived just before the wallet was locked.
    const inbox=()=>{
      pendingInbox.current=!actor;
      if(actor)setTap({owner:actor});
    };
    if(actor&&pendingInbox.current)inbox();
    window.addEventListener("arket-open-inbox",inbox);
    if(!actor)window.addEventListener("arket-open-updates",inbox);
    return ()=>{
      window.removeEventListener("arket-open-inbox",inbox);
      window.removeEventListener("arket-open-updates",inbox);
    };
  },[actor]);
  const link=useTradeLink();
  useEffect(()=>{
    if(!actor||!link)return;
    clearTradeLink(link);
    setTap(link==="updates"?{owner:actor}:{owner:actor,tag:link});
  },[actor,link]);
  const activation=useMemo(()=>{
    if(!tap||tap.owner!==actor||!ready)return;
    return {consume:()=>setTap(current=>current===tap?undefined:current),
      trade_id:tap.trade_id??(tap.tag?noticeTarget(tap.tag,ownedIDs):undefined)};
  },[tap,actor,ready,ownedIDs]);
  const latest=useRef(trades);
  latest.current=trades;
  const alerts=useMemo(()=>{
    if(!actor)return;
    const browser=native?undefined:browserNotifications();
    if(!native&&!browser)return;
    const policy=tradeNotifications();
    let generation=0;
    let target:string|undefined,tag:string|undefined;
    const sendNative=async(kind:Command,portrait?:string,tag?:string)=>{
      try{return await native?.invoke<AlertReply>("trade_notification",{kind,portrait,...(tag?{tag}:{})});}
      catch{/* Alerts are optional. The authenticated inbox remains the source of truth. */}
    };
    const open=()=>setTap({owner:actor,trade_id:target});
    const clear=()=>{
      generation++;
      policy.foreground();
      if(keepingTradeSync())return;
      if(browser)browser.clear();
      else void sendNative("clear");
    };
    const show=async({kind,event}:TradeNotice)=>{
      const ticket=++generation;
      const trade=event&&latest.current.find(row=>row.id===event.trade_id);
      const portrait=!(browser&&pushExpiry()>Date.now()/1000)&&!discreetAlerts.get()&&trade&&event&&"seq" in event?await icon(trade,event):undefined;
      if(ticket!==generation||!away())return;
      target=event?.trade_id;
      tag=mobileShell&&target?noticeTag(target):undefined;
      if(browser)await browser.show(kind,portrait).catch(()=>{});
      else if(discreetAlerts.get())await sendNative("private",undefined,tag);
      else await sendNative(kind,portrait,tag);
    };
    return {
      browser,
      // A browser permission prompt may outlive this unlock. Never ask a
      // replacement wallet to sign the preceding session's subscription.
      async webPush(input:Parameters<typeof wallet.webPush>[0]){
        if(wallet.snapshot().sessionActor!==actor)throw Error("Wallet session changed.");
        return wallet.webPush(input);
      },
      listen(){
        let listening=true;
        const consumeTap=async()=>{
          if(!listening)return;
          const result=await sendNative("activation");
          if(listening&&result?.tag)setTap({owner:actor,tag:result.tag,trade_id:result.tag===tag?target:undefined});
        };
        if(native){
          window.addEventListener("arket-notice-tap",consumeTap);
          // Don't consume a one-shot launch during React's setup/cleanup probe.
          queueMicrotask(consumeTap);
        }
        if(!mobileShell)window.addEventListener("arket-open-updates",open);
        return ()=>{
          listening=false;
          window.removeEventListener("arket-notice-tap",consumeTap);
          window.removeEventListener("arket-open-updates",open);
        };
      },
      away:()=>browser&&!browser.granted()?document.visibilityState!=="visible":away(),
      start:policy.start,
      ingest(rows:TradeCue[],background:boolean,eligible?:TradeReminder[]){
        const fresh=plan?rows.filter(row=>!("kind" in row)||!plan.scheduled(row)):rows;
        const notice=policy.ingest(fresh,background&&(!browser||browser.granted()),performance.now(),eligible);
        if(notice==="clear"){target=tag=undefined;clear();}
        else if(notice)void show(notice);
      },
      clear,
      prepare:()=>void sendNative("prepare"),
      stop:()=>{if(mobileShell&&!keepingTradeSync())void sendNative("stop");},
    };
  },[actor,plan]);

  useEffect(()=>{
    if(!actor||!alerts?.browser?.granted()||!pushExpiry())return;
    let current=true;
    void import("./web-push").then(({maintainPush})=>maintainPush(alerts.webPush,()=>current)).catch(()=>{});
    return ()=>{current=false;};
  },[actor,alerts]);
  const active=!!alerts&&trades.some(trade=>!["draft","paused","completed","withdrawn","refunded","resolved"].includes(trade.state));
  useEffect(()=>{
    if(!alerts)return;
    const stopListening=alerts.browser?.listen();
    const stopTaps=alerts.listen();
    let background=true;
    const foreground=()=>{
      if(away()){background=true;return;}
      if(background)alerts.clear();
      background=false;
    };
    if(alerts.browser)window.addEventListener("pagehide",alerts.clear);
    window.addEventListener("focus",foreground);
    window.addEventListener("blur",foreground);
    window.addEventListener("arket-visibility",foreground);
    document.addEventListener("visibilitychange",foreground);
    foreground();
    return ()=>{
      window.removeEventListener("pagehide",alerts.clear);
      window.removeEventListener("focus",foreground);
      window.removeEventListener("blur",foreground);
      window.removeEventListener("arket-visibility",foreground);
      document.removeEventListener("visibilitychange",foreground);
      stopTaps();
      stopListening?.();
      alerts.clear();
    };
  },[alerts]);
  useEffect(()=>{
    if(!alerts||!active)return;
    const disarm=armTradeSync(alerts.browser);
    if(alerts.browser)return disarm;
    // Android stays armed between pauses. A focus/visibility pair on
    // resume must not request permission or re-register the listener.
    const remove=()=>{
      window.removeEventListener("focus",prepare);
      document.removeEventListener("visibilitychange",prepare);
    };
    const prepare=()=>{if(!away()){remove();alerts.prepare();}};
    window.addEventListener("focus",prepare);
    document.addEventListener("visibilitychange",prepare);
    prepare();
    return ()=>{remove();disarm();alerts.stop();};
  },[alerts,active]);
  return {alerts,activation};
}
