import type {Trade} from "../protocol";
import type {TelegramPreferences} from "../wallet/telegram";
import {readTradeDetails} from "../trade/lifecycle";
import {labFixture,LAB_TIME,type LabSelection,type SceneID,type TraderRole} from "./trade-scenes";
import {telegramOffer} from "./telegram-offer";
import copy from "./telegram-messages.json" with {type:"json"};

type Chat={
  linked:boolean;
  error?:string;
  pairing?:{code:string;expires:number;attempts:number};
  preferences:TelegramPreferences;
  messages:{text:string;at:number}[];
};
type Inboxes=Record<TraderRole,Chat>&{lastChat?:Record<string,number>};
const defaults=():Chat=>({linked:true,preferences:{trades:true,offers:true,rules:[{side:"either",currency:"",method:""}]},messages:[]});
export const newInboxes=():Inboxes=>({buyer:defaults(),seller:defaults()});

function receive(chat:Chat,text:string,at:number):Chat{
  return {...chat,messages:[{text,at},...chat.messages.slice(0,99)]};
}

export type BotCommand={kind:"test"|"stop"}|{kind:"start"|"confirm";code:string}|{kind:"save";preferences:TelegramPreferences}|{kind:"clear"};

export function command(chat:Chat,request:BotCommand,at:number):Chat{
  switch(request.kind){
    case "clear":return {...chat,messages:[]};
    case "test":return chat.linked?receive(chat,copy.test,at):chat;
    case "stop":return receive({linked:false,preferences:{offers:false,trades:true,rules:[]},messages:chat.messages},copy.stop,at);
    case "start":return chat.linked?chat:receive({...chat,error:undefined,pairing:{code:request.code,expires:at+600000,attempts:0}},copy.code.replace("{code}",request.code),at);
    case "confirm":{
      const p=chat.pairing;
      if(!p)return chat;
      if(at>=p.expires)return {...chat,pairing:undefined,error:"Code expired. Connect again for a new code."};
      if(p.code!==request.code)return p.attempts===4
        ? {...chat,pairing:undefined,error:"Five incorrect attempts. Connect again for a new code."}
        : {...chat,pairing:{...p,attempts:p.attempts+1},error:"Incorrect code. Use the latest six digits."};
      return receive({...chat,linked:true,pairing:undefined,error:undefined},copy.connected,at);
    }
    case "save":return chat.linked?{...chat,preferences:request.preferences}:chat;
  }
}

// Preview alerts use the sender's role only. Chat text stays in the room.
export type LabEvent={action:string;trade:Trade;now:number;sender?:TraderRole};
const statuses:Record<string,string>=copy.status;
export function deliver(boxes:Inboxes,{action,trade,now,sender}:LabEvent,at:number):Inboxes{
  const maker=trade.maker_role,peer=maker==="buyer"?"seller":"buyer";
  const next={...boxes};
  function send(role:TraderRole,text:string){
    next[role]=receive(next[role],text,at);
  }
  if(action==="chat"){
    if(!sender||!trade.taker||!["matched","funded","payment_sent","cancelling"].includes(trade.state))return boxes;
    const previous=boxes.lastChat?.[trade.id];
    next.lastChat={...boxes.lastChat,[trade.id]:at};
    if(previous!==undefined&&at-previous<=300000)return next;
  }
  function status(event:string){
    // The preview has no private case audience. Never broadcast a reply.
    if(event==="case_reply")return;
    const paired=event==="complete"&&trade.state==="matched";
    if(paired&&(!trade.details||!readTradeDetails(trade).makerBondPaired))return;
    const text=statuses[event+":"+trade.state]??statuses[event];
    if(!text)return;
    for(const role of [maker,peer] as const){
      if(event==="fund_manually"&&(maker!=="seller"||role!==maker))continue;
      if((paired||event==="contribution_returned"||event==="return_follow_up")&&role===maker||event==="chat"&&sender===role)continue;
      const chat=boxes[role];
      if(chat.linked&&chat.preferences.trades&&(role===maker||trade.taker))
        send(role,text.replace("{id}",trade.id.slice(-6)));
    }
  }
  status(action==="lock"?"complete":action);
  // Some preview buttons jump through settlement in one step.
  if((action==="release"&&trade.state==="completed")||(action==="accept_ruling"&&trade.state==="resolved")||
     (["refund","return_cancelled"].includes(action)&&trade.state==="refunded"))status("complete");
  const subscriber=boxes[peer];
  if((action==="publish"||action==="resume")&&subscriber.linked&&subscriber.preferences.offers){
    const offer=telegramOffer(trade,subscriber.preferences.rules,now);
    if(offer)send(peer,offer);
  }
  return next;
}

// Entering a scene replays its defining event. Time passing, verification,
// drafts, statements and outages do not themselves generate notifications.
const sceneAction:Partial<Record<SceneID,string>>={
  listed:"publish","mixed-offer":"publish",paused:"pause",withdrawing:"withdraw",withdrawn:"complete",
  matched:"match","seller-funded":"complete",funded:"payout",payment_sent:"paid",releasing:"release",completed:"complete",
  "cancel-requested":"cancel","cancel-received":"cancel","early-cancelled":"cancel_early",
  "early-returned":"complete","bond-pending":"contribution_returned","bond-settled":"maker_penalty",
  refunding:"refund",refunded:"complete","partial-refund":"complete",disputed:"dispute",
  "ruling-buyer":"ruling","ruling-seller":"ruling",adjudicating:"accept_ruling",resolved:"complete",
};
export function sceneEvent(scene:SceneID,maker:TraderRole,surface:LabSelection["surface"]):LabEvent|undefined{
  const action=sceneAction[scene];
  if(surface==="room"&&action)return {action,trade:labFixture({scene,maker,viewer:maker}).trade,now:LAB_TIME};
}

// The lab owns its same-origin iframe. Detached previews cannot notify the
// workspace, and the standalone product preview has no listener or transport.
export const labEventName="arket-lab-trade";
export function announce(action:string,trade:Trade,now:number,sender?:TraderRole){
  window.frameElement?.dispatchEvent(new CustomEvent<LabEvent>(labEventName,{bubbles:true,detail:{action,trade,now,sender}}));
}
