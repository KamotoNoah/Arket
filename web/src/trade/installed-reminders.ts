import type {TradeReminder} from "./attention";
import {noticeTag} from "./notice-target";
import {reminderKey} from "./notifications";

export type LocalReminder={at:number;until:number;tag:string;kind:Exclude<TradeReminder["kind"],"recover">|"recover_due"|"private"};

// Keep trade IDs inside this unlocked session. A native tag remains stable
// through repaint and refresh, and changes with each new deadline.
export function installedReminders(submit:(events:LocalReminder[])=>Promise<void>){
  let tags=new Map<string,string>(),sent=new Set<string>();
  let last="",generation=0,privatePlan=false;
  let chain=Promise.resolve();
  return {
    scheduled:(item:TradeReminder)=>sent.has(reminderKey(item)),
    update(rows:readonly TradeReminder[],discreet:boolean,now=Math.floor(Date.now()/1000)){
      // A single invalid entry or repeated tag rejects the whole native list.
      const unique=new Map<string,TradeReminder>();
      for(const row of rows){
        const key=reminderKey(row),until=row.until??row.at+86400;
        if(!Number.isSafeInteger(row.at)||!Number.isSafeInteger(until)||row.at<=0||until<=row.at||
          until<=now||until>now+366*86400||row.at<=now&&!sent.has(key))continue;
        unique.set(key,row);
      }
      const ordered=[...unique.values()]
        .sort((a,b)=>a.at-b.at||reminderKey(a).localeCompare(reminderKey(b))).slice(0,48);
      const next=JSON.stringify([discreet,ordered.map(row=>[reminderKey(row),row.until])]);
      if(next===last)return chain;
      last=next;
      // Replace future OS timers when their content changes. A due alarm
      // may still be awaiting permission and must keep its delivery key.
      const replace=privatePlan!==discreet;
      privatePlan=discreet;
      const nextTags=new Map<string,string>();
      const events=ordered.map((item):LocalReminder=>{
        const key=reminderKey(item);
        const tag=(replace&&item.at>now?undefined:tags.get(key))??noticeTag(item.trade_id);
        nextTags.set(key,tag);
        return {at:item.at,until:item.until??item.at+86400,tag,
          kind:discreet?"private":item.kind==="recover"?"recover_due":item.kind};
      });
      tags=nextTags;
      const version=++generation;
      chain=chain.then(async()=>{
        if(version!==generation)return;
        try{
          await submit(events);
          if(version===generation)sent=new Set(nextTags.keys());
        }catch{
          if(version===generation){last="";sent.clear();}
        }
      });
      return chain;
    },
    stop(){generation++;last="";tags.clear();sent.clear();},
  };
}
