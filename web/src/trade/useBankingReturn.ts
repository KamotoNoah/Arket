import {useEffect,useLayoutEffect,useRef,useState,type RefObject} from "react";
import {mobileShell,copyPrivate} from "../installed";
import type {Trade} from "../protocol";
import {feedbackCue} from "../ui/feedback";
import {savePlace,savedPlace,samePlace} from "./mobile-return";

export function useBankingReturn(account:string|undefined,trade:Trade,list:RefObject<HTMLElement|null>,atBottom:RefObject<boolean>,loadingChat:boolean){
  const [copied,setCopied]=useState("");
  const restored=useRef(false);
  function remember(){
    if(!mobileShell||!account)return;
    savePlace(account,trade,Math.max(0,window.scrollY),
      atBottom.current?undefined:Math.max(0,list.current?.scrollTop??0));
  }
  useEffect(()=>{
    if(!mobileShell||!account)return;
    const hidden=()=>{if(document.hidden)remember();};
    document.addEventListener("visibilitychange",hidden);
    window.addEventListener("pagehide",remember);
    window.addEventListener("arket-suspend",remember);
    return ()=>{
      document.removeEventListener("visibilitychange",hidden);
      window.removeEventListener("pagehide",remember);
      window.removeEventListener("arket-suspend",remember);
    };
  },[account,trade]);
  useLayoutEffect(()=>{
    if(!mobileShell||restored.current||!account)return;
    const place=savedPlace();
    if(!place||!samePlace(account,trade,place)){restored.current=true;return;}
    // The browser clamps the page offset while the transcript is still short,
    // even when the conversation itself should reopen at the bottom.
    if(loadingChat)return;
    const frame=requestAnimationFrame(()=>{
      restored.current=true;
      if(list.current&&place.chat!==undefined){
        atBottom.current=false;
        list.current.scrollTop=place.chat;
      }
      window.scrollTo({top:place.y,behavior:"instant"});
    });
    return ()=>cancelAnimationFrame(frame);
  },[account,trade,loadingChat]);
  useEffect(()=>{
    if(!copied)return;
    const timer=setTimeout(()=>setCopied(""),2000);
    return ()=>clearTimeout(timer);
  },[copied]);
  async function copyDetail(key:string,text:string){
    remember();
    try{await copyPrivate(text);setCopied(key);feedbackCue("selection");}
    catch{setCopied("failed");}
  }
  return {copied,copyDetail};
}
