import type {Trade} from "../protocol";
import type {WalletReply} from "../wallet/types";
import {sendChat,type ChatSender} from "./chat-delivery";
import {sameReviewTerms} from "./lifecycle";
import type {TradeDetails} from "./model";

type Message=NonNullable<WalletReply["messages"]>[number];
type Draft={text:string;saving?:Message;pending?:Message[];refused?:Message[];error?:string};
type History={admission:string;rows:Message[];cursor:string};
export type ChatWallet=ChatSender&Pick<typeof import("../wallet/client").wallet,"tradeChat">;
type ChatRead={
  wallet:ChatWallet;
  trade:Trade;
  admission:string;
  revision:number;
  connected:boolean;
  connecting:boolean;
  onMessage:()=>void;
};
const empty:Draft={text:""};

function unsent(draft:Draft,message:Message,error:string):Draft{
  return draft.text
    ? {...draft,error,refused:[...(draft.refused??[]),message]}
    : {...draft,error,text:message.text};
}

// A new set of locks needs fresh admission, but the same two personas keep
// their draft and cursor. Frozen chat always starts from the complete history.
export function chatScope(trade:Trade,d:Pick<TradeDetails,"generation"|"locks"|"dispute"|"disputeTranscriptDigest">,
  actor:string,session?:string){
  const frozen=d.disputeTranscriptDigest??d.dispute?.command.command_id;
  const identity=JSON.stringify([session,trade.id,d.generation,actor,trade.maker,trade.taker,frozen]);
  const admission=JSON.stringify([identity,trade.state,d.locks.map(({txid,vout})=>[txid,vout])]);
  return {identity,admission,actor,frozen:!!d.dispute||!!frozen,
    cacheable:!!session && !!actor && (trade.maker===actor||trade.taker===actor)};
}

// One collection per wallet session. A delivery belongs to its original
// draft even after that room unmounts. The worker owns the signed command.
export function tradeChats(){
  const drafts=new Map<string,Draft>();
  const history=new Map<string,History>();
  const viewers=new Map<string,(delivered?:boolean)=>void>();
  const stopDelivery=new WeakMap<Message,()=>void>();
  let localID=0;

  function update(key:string,change:(draft:Draft)=>Draft,delivered=false){
    const old=drafts.get(key)??empty;
    const next=change(old);
    if(next===old)return;
    if(next.text||next.saving||next.error||next.pending?.length||next.refused?.length)drafts.set(key,next);
    else drafts.delete(key);
    viewers.get(key)?.(delivered);
  }

  // Keep the wait with the pending message so closing the view releases
  // its transcript without discarding the delivery or a newer draft.
  function trackPending(key:string,message:Message,delivery:Awaited<ReturnType<typeof sendChat>>){
    stopDelivery.set(message,delivery.stop);
    delivery.onResult(result=>update(key,old=>{
      const pending=old.pending??[];
      if(!pending.includes(message))return old;
      if(result.status==="delivered")
        return {...old,pending:pending.map(row=>row===message?{...row,pending:false}:row)};
      return unsent({...old,pending:pending.filter(row=>row!==message)},message,result.message);
    },result.status==="delivered"));
  }

  function open(scope:ReturnType<typeof chatScope>,connected:boolean){
    const {identity:key,actor,frozen,cacheable}=scope;
    const cached=connected&&cacheable&&!frozen?history.get(key):undefined;
    const restored=cached?.admission===scope.admission?cached:undefined;
    let rows=restored?.rows??[],cursor=restored?.cursor,loaded=!!restored;
    let admission=restored?.admission,error="";
    // Display evidence belongs to the exact wallet reply, never the cached transcript.
    let escrowCheck:({trade:Trade}&WalletReply["escrowCheck"])|undefined;
    let current:ChatRead|undefined,last:ChatRead|undefined;
    type Refresh={admissionOnly:boolean;reply?:Promise<WalletReply>};
    let running:Refresh|undefined;
    let again=false,attempt=0,timer:ReturnType<typeof setTimeout>|undefined;
    let listener:(()=>void)|undefined;

    let transcript:Message[]|undefined,outgoing:Message[]|undefined,saving:Message|undefined,messages:Message[]=[];
    function view(){
      const draft=drafts.get(key)??empty;
      // Typing the next draft shouldn't rebuild or scroll the transcript.
      if(transcript!==rows||outgoing!==draft.pending||saving!==draft.saving){
        transcript=rows;outgoing=draft.pending;saving=draft.saving;
        messages=outgoing?.length||saving?rows.concat(outgoing??[],saving??[]):rows;
      }
      return {draft,messages,loaded,admission,error,escrowCheck};
    }
    let snapshot=view();
    function publish(delivered=false){
      snapshot=view();
      listener?.();
      if(delivered)void refresh();
    }
    function hide(){
      clearTimeout(timer);
      current=last=undefined;
      running=undefined;
      again=false;
      attempt=0;
    }
    function subscribe(notify:()=>void){
      listener=notify;
      viewers.set(key,publish);
      if(snapshot.draft!==(drafts.get(key)??empty))publish();
      return ()=>{
        if(viewers.get(key)===publish)viewers.delete(key);
        listener=undefined;
        hide();
      };
    }

    function accept(read:ChatRead,received:Message[]){
      const live=!frozen && !!last;
      const seen=new Set(rows.map(row=>row.id));
      if(frozen||!loaded)rows=received;
      else if(received.length)rows=[...rows,...received.filter(row=>!seen.has(row.id))];
      loaded=true;
      cursor=rows.at(-1)?.id;
      last=read;
      // A transcript may arrive before the delivery callback.
      const confirmed=new Set(received.map(row=>row.id));
      const pending=drafts.get(key)?.pending;
      if(pending?.some(message=>confirmed.has(message.id))){
        for(const message of pending)if(confirmed.has(message.id))stopDelivery.get(message)?.();
        update(key,old=>({...old,pending:pending.filter(message=>!confirmed.has(message.id))}));
      }
      if(live && received.some(row=>row.actor!==actor&&!row.pending&&!seen.has(row.id)))read.onMessage();
    }

    // Renewal can replace a payout without changing the conversation or
    // outpoints. Recheck the latest snapshot without rereading its messages.
    function refreshEscrow(previous:Trade){
      const trade=current?.trade;
      if(running||error||!loaded||!trade||previous===trade||frozen||
        (trade.state!=="funded"&&trade.state!=="payment_sent"))return;
      if((escrowCheck||previous.details!==trade.details)&&!sameReviewTerms(previous,trade))void refresh(true);
    }

    async function refresh(admissionOnly=false){
      const read=current;
      if(!read)return;
      if(running){again=true;return;}
      clearTimeout(timer);
      // The same view can reopen with identical inputs while an earlier
      // read is still outstanding. Each request must own its own reply.
      const request:Refresh={admissionOnly};
      running=request;
      again=false;
      try{
        request.reply=read.wallet.tradeChat(read.trade,frozen?undefined:cursor,admissionOnly);
        const reply=await request.reply;
        if(running!==request)return;
        attempt=0;
        admission=read.admission;
        escrowCheck=reply.escrowCheck?{trade:read.trade,...reply.escrowCheck}:undefined;
        error="";
        if(!admissionOnly)accept(read,reply.messages??[]);
        if(!frozen && cacheable && cursor){
          history.delete(key);
          history.set(key,{admission,cursor,rows:rows.slice(-100)});
          if(history.size>2)history.delete(history.keys().next().value!);
        }
        publish();
      }catch{
        if(running!==request)return;
        escrowCheck=undefined;
        error="Could not refresh the conversation. Retrying automatically.";
        publish();
        again=false;
        timer=setTimeout(()=>void refresh(),Math.min(500*2**attempt++,5000));
      }finally{
        if(running===request){
          running=undefined;
          if(again)void refresh();
          else refreshEscrow(read.trade);
        }
      }
    }

    function observe(read?:ChatRead){
      if(!read){hide();return;}
      const before=current;
      current=read;
      // Keep the latest trade for signing even when its new revision
      // changes neither chat admission nor the transcript.
      if(before?.admission===read.admission && before.revision===read.revision && before.connected===read.connected)
        return refreshEscrow(before.trade);
      // The initial worker read already waits for connection. A real hint
      // during that wait still needs a second incremental read.
      if(running && !loaded && before?.connecting && !before.connected && read.connected &&
        before.admission===read.admission && before.revision===read.revision)return;
      // Do not turn an interrupted transcript read into an admission-only
      // check when the escrow changes before the message hint is covered.
      const needsHistory=!!error || again || running?.admissionOnly===false;
      if(before?.admission!==read.admission){
        running=undefined;
        attempt=0;
      }
      const admissionOnly=!needsHistory && !frozen && loaded && last?.revision===read.revision && last.connected===read.connected;
      void refresh(admissionOnly);
    }

    async function send(retryID?:string){
      const read=current;
      const draft=drafts.get(key);
      if(!read||frozen||!loaded||!draft||draft.saving)return;
      const retry=retryID?draft.refused?.find(message=>message.id===retryID):undefined;
      const value=retryID?retry?.text:draft.text;
      if(!value?.trim())return;
      // A local bubble is not a saved command. Only the worker can assign a
      // signed ID and own retries after the durable write.
      const local={id:`local:${++localID}`,actor,text:value.trim(),pending:true};
      update(key,old=>({...old,saving:local,error:undefined,
        ...(retry?{refused:old.refused?.filter(message=>message!==retry)}:{text:""})}));
      try{
        // Funding can change between pressing and releasing Send. Keep the
        // tap in the same conversation, but never sign under the old check.
        if(admission!==read.admission){
          await running?.reply;
          if(admission!==read.admission||current?.admission!==admission)
            throw new Error("Chat changed while saving.");
        }
        const delivery=await sendChat(read.wallet,read.trade,value);
        const {id}=delivery;
        const confirmed=rows.some(row=>row.id===id)||history.get(key)?.rows.some(row=>row.id===id);
        const message={...local,id};
        update(key,old=>({...old,saving:undefined,
          pending:confirmed?old.pending:[...(old.pending??[]),message]}));
        if(confirmed)delivery.stop();
        else trackPending(key,message,delivery);
      }catch{
        update(key,old=>unsent({...old,saving:undefined},{...local,text:value},"Message couldn't be saved. Edit it or try sending again."));
        return current?.admission===read.admission?"failed":undefined;
      }
    }

    return {
      subscribe,snapshot:()=>snapshot,observe,send,
      edit:(text:string)=>update(key,old=>({...old,text})),
      restore:(id:string)=>update(key,old=>{
        const message=old.refused?.find(row=>row.id===id);
        return old.text||!message?old:{...old,text:message.text,refused:old.refused?.filter(row=>row!==message)};
      }),
    };
  }
  return {open};
}
