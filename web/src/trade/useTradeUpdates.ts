import {useEffect, useMemo, useRef, useState} from "react";
import type {Trade} from "../protocol";
import {listenForTradeSounds,playTradeUpdate} from "../ui/feedback";
import {tradeSoundPlayer} from "./update-sound";
import {wallet} from "../wallet/client";
import type {TradeUpdateRead} from "../wallet/storage";
import {request} from "./client";
import {newerSequence,presentTradeUpdate,type TradeCue,type TradeUpdate,type TradeUpdatePage} from "./update-view";
import type {TradeReminder} from "./attention";
import {reminderKey} from "./notifications";
import {mobileAlerts,useTradeNotifications} from "./useTradeNotifications";

const PAGE_SIZE=30;
const unread=(read:TradeUpdateRead|undefined,event:TradeUpdate)=>!!read&&newerSequence(event.seq,read.trades[event.trade_id]??read.baseline??"0");

export function useTradeUpdates(actor:string|undefined,visibleTrade:string|undefined,trades:Trade[],ownedIDs:ReadonlySet<string>,ready:boolean,reminders:TradeReminder[],deadlines?:TradeReminder[]){
  const scope=useRef({actor,heads:new Map<string,TradeUpdate>(),seen:new Map<string,string>(),granted:new Set<string>()});
  if(scope.current.actor!==actor)scope.current={actor,heads:new Map(),seen:new Map(),granted:new Set()};
  const owner=scope.current;
  const {alerts:notifications,activation}=useTradeNotifications(actor,trades,ownedIDs,ready,deadlines);
  const reminded=useMemo(()=>new Set<string>(),[owner]);
  const soundUpdates=useMemo(()=>tradeSoundPlayer(playTradeUpdate),[owner]);
  useEffect(()=>{if(actor)return listenForTradeSounds();},[actor]);
  const current=()=>!!actor&&scope.current===owner;
  const [read,setRead]=useState<{owner:typeof owner; value:TradeUpdateRead}>();
  const [recent,setRecent]=useState<{owner:typeof owner; rows:TradeUpdate[]}>();
  const [cue,setCue]=useState<{owner:typeof owner; rows:TradeCue[]}>();
  const [error,setError]=useState<{owner:typeof owner; message:string}>();
  const visible=useRef(visibleTrade);
  visible.current=visibleTrade;
  const dismiss=()=>setCue(old=>old?.owner===owner?undefined:old);

  useEffect(()=>{
    if(!actor){setRead(undefined);setRecent(undefined);setCue(undefined);setError(undefined);}
  },[actor]);
  useEffect(()=>{
    if(!visibleTrade)return;
    setCue(old=>{
      if(old?.owner!==owner||!old.rows.some(row=>row.trade_id===visibleTrade))return old;
      const rows=old.rows.filter(row=>row.trade_id!==visibleTrade);
      return rows.length?{owner,rows}:undefined;
    });
  },[owner,visibleTrade]);

  useEffect(()=>{
    if(!actor)return;
    const away=notifications?.away()??(document.visibilityState!=="visible");
    const fresh=reminders.filter(row=>{
      const key=reminderKey(row);
      if(reminded.has(key))return false;
      reminded.add(key);
      return away||visible.current!==row.trade_id;
    });
    notifications?.ingest(fresh,away,reminders);
    setCue(old=>{
      const previous=old?.owner===owner?old.rows:[];
      const rows=previous.filter(row=>!("kind" in row)||reminders.some(item=>reminderKey(item)===reminderKey(row)));
      if(!away)rows.push(...fresh);
      if(!rows.length)return undefined;
      if(rows.length===previous.length&&rows.every((row,i)=>row===previous[i]))return old;
      return {owner,rows:rows.slice(-PAGE_SIZE)};
    });
  },[actor,owner,notifications,reminders,reminded]);

  function retain(mark:Parameters<typeof wallet.tradeUpdateRead>[0]){
    if(!current())return;
    void wallet.tradeUpdateRead(mark).then(value=>{
      if(current()){setRead({owner,value});setError(undefined);}
    }).catch(()=>{
      if(current())setError({owner,message:"Read positions could not be saved on this device."});
    });
  }
  function ingest(rows:TradeUpdate[],source:"live"|"heads"|"history"){
    if(!current()||!rows.length)return;
    const away=notifications?.away()??(document.visibilityState!=="visible");
    if(source!=="history")notifications?.ingest(rows,away);
    const attention:TradeUpdate[]=[],audible:TradeUpdate[]=[];
    for(const row of rows){
      const head=owner.heads.get(row.trade_id);
      if(!head||newerSequence(row.seq,head.seq))owner.heads.set(row.trade_id,row);
      if(source!=="live"||!newerSequence(row.seq,owner.seen.get(row.trade_id)??"0"))continue;
      owner.seen.set(row.trade_id,row.seq);
      if(away)continue;
      audible.push(row);
      if(visible.current!==row.trade_id&&presentTradeUpdate(row).attention)attention.push(row);
    }
    if(audible.length)soundUpdates(audible);
    setRecent(old=>{
      const rowsBySequence=new Map((old?.owner===owner?old.rows:[]).map(row=>[row.seq,row]));
      for(const row of rows)rowsBySequence.set(row.seq,row);
      return {owner,rows:[...rowsBySequence.values()].sort((a,b)=>newerSequence(a.seq,b.seq)?-1:1).slice(0,PAGE_SIZE)};
    });
    if(attention.length){
      setCue(old=>({owner,rows:[...(old?.owner===owner?old.rows:[]),...attention].slice(-PAGE_SIZE)}));
    }
  }
  const position=read?.owner===owner?read.value:undefined;
  return {
    ingest,
    activation,
    mobileAlerts,
    grant:(ids:string[])=>{if(current())for(const id of ids)owner.granted.add(id);},
    historyVersion:owner.granted.size,
    start:(baseline:string)=>{if(current()){notifications?.start(baseline);retain({baseline});}},
    mark:(event:TradeUpdate)=>retain({trade:event.trade_id,through:event.seq}),
    unread:(event:TradeUpdate)=>unread(position,event),
    hasUnread:[...owner.heads.values()].some(event=>unread(position,event)),
    recent:recent?.owner===owner?recent.rows:[],
    cues:cue?.owner===owner?cue.rows:[],
    requestNotifications:notifications?.browser?.request,
    webPush:notifications?.browser?notifications.webPush:undefined,
    dismiss,
    error:error?.owner===owner?error.message:undefined,
    history:async(before?:string)=>{
      const page=await request<TradeUpdatePage>("changes",{history:true,...(before?{before}:{})});
      if(!current())throw new Error("Wallet session changed.");
      ingest(page.updates,"history");
      return page;
    },
  };
}
