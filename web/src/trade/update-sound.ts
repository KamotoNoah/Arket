import type {Sound} from "../ui/sounds";
import type {TradeUpdate} from "./update-view";

type Update=Pick<TradeUpdate,"action"|"state"|"source">;

const priority={
  selection:1,success:1,commit:1,message:2,listed:3,secured:3,releasing:3,closed:4,
  matched:5,ready:5,reported:5,attention:5,completed:6,
} satisfies Partial<Record<Sound,number>>;
type UpdateSound=keyof typeof priority;

// Use the action as well as the resulting state. A declined cancellation can
// restore payment_sent, and "complete" can refer to just the maker's deposit.
export function updateSound({action,state,source}:Update):UpdateSound|undefined{
  switch(action){
    case "draft":return "success";
    case "publish":
    case "resume":return state==="listed"?"listed":"attention";
    case "match":return state==="funded"?"ready":"matched";
    case "fund_manually":return source==="platform"&&state==="matched"?"attention":undefined;
    case "pair_bond":
    case "funding":return source==="peer"?"selection":undefined;
    case "payout":return "ready";
    case "chat":return source==="peer"?"message":undefined;
    case "paid":return "reported";
    case "release":return "releasing";
    case "contribution_returned":
    case "return_follow_up":
      if(source==="platform"&&state==="refunding")return action==="return_follow_up"?"attention":"closed";
      return;
    case "complete":
      if(state==="completed")return "completed";
      if(state==="matched")return "secured";
      if(state==="refunding"||state==="refunded"||state==="withdrawn"||state==="resolved")return "closed";
      return;
    case "dispute":
    case "open_bitcoin":
    case "ruling":
    case "escrow_follow_up":
    case "cancel":
    case "cancel_early":
    case "decline":return "attention";
    case "pause":return "commit";
    case "withdraw":
    case "return_cancelled":
    case "refund":
    case "accept_ruling":
    case "retract":return source==="you"?undefined:"commit";
  }
}

// One phrase per stream batch. Keep quick chat bursts and successive locks
// from covering the next milestone.
export function tradeSoundPlayer(play:(sound:Sound)=>void){
  let last:UpdateSound|undefined,playedAt=0;
  return (rows:readonly Update[],now=performance.now())=>{
    let next:UpdateSound|undefined;
    for(const row of rows){
      const sound=updateSound(row);
      if(sound&&(!next||priority[sound]>=priority[next]))next=sound;
    }
    if(!next)return;
    if(last&&now-playedAt<(last==="message"?900:400)&&
      (next===last||priority[next]<priority[last]))return;
    last=next;
    playedAt=now;
    play(next);
  };
}
