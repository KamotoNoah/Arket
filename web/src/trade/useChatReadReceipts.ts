import {useLayoutEffect,type RefObject} from "react";
import {appVisible} from "../installed";

// Observe incoming text, not the entire bubble. Seeing a portrait, a push
// notification or just the latest message never marks older messages read.
export function useChatReadReceipts(list:RefObject<HTMLElement|null>,messages:readonly unknown[],
  markRead:(ids:string[])=>void,enabled:boolean){
  useLayoutEffect(()=>{
    const log=list.current;
    if(!enabled||!log)return;
    const unread=log.querySelectorAll<HTMLElement>("[data-unread-chat]");
    if(!unread.length)return;
    const visible=new Set<HTMLElement>();
    const events=new AbortController();
    const viewport=window.visualViewport;
    let timer:number|undefined;

    const report=()=>{
      if(!appVisible()||!document.hasFocus()||document.querySelector(":is(dialog[open],:popover-open)"))return;
      const bounds=log.getBoundingClientRect();
      const top=Math.max(bounds.top,viewport?.offsetTop??0);
      const bottom=Math.min(bounds.bottom,(viewport?.offsetTop??0)+(viewport?.height??innerHeight));
      const ids:string[]=[];
      for(const text of visible){
        const rect=text.getBoundingClientRect();
        const start=Math.max(top,rect.top),end=Math.min(bottom,rect.bottom);
        // Long messages cannot fit in the compact transcript. Require a
        // screenful of text when the message is taller than the transcript.
        if(end<=start||end-start+1<Math.min(rect.height,bounds.height*.8))continue;
        if(!text.contains(document.elementFromPoint(rect.left+rect.width/2,(start+end)/2)))continue;
        ids.push(text.dataset.unreadChat!);
      }
      if(ids.length)markRead(ids);
    };
    function schedule(){
      if(events.signal.aborted)return;
      window.clearTimeout(timer);
      if(visible.size&&appVisible()&&document.hasFocus())timer=window.setTimeout(report,300);
    }
    const observer=new IntersectionObserver(entries=>{
      for(const {target,isIntersecting} of entries){
        if(isIntersecting)visible.add(target as HTMLElement);
        else visible.delete(target as HTMLElement);
      }
      schedule();
    },{threshold:[0,1]});
    unread.forEach(text=>observer.observe(text));
    const options={capture:true,passive:true,signal:events.signal};
    for(const event of ["scroll","resize","focus","blur","visibilitychange","arket-visibility","close","toggle"])
      window.addEventListener(event,schedule,options);
    viewport?.addEventListener("resize",schedule,options);
    viewport?.addEventListener("scroll",schedule,options);
    return ()=>{
      observer.disconnect();
      events.abort();
      window.clearTimeout(timer);
    };
  },[list,messages,markRead,enabled]);
}
