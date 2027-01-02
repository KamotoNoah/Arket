import type {Trade} from "../protocol";
import type {ChatResult,WalletReply} from "../wallet/types";
import {sendChat,type ChatSender} from "./chat-delivery";
import {sameReviewTerms} from "./lifecycle";
import type {TradeDetails} from "./model";

type Message=NonNullable<WalletReply["messages"]>[number];
type Draft={text:string;saving?:Message;pending?:Message[];refused?:Message[];error?:string};
type History={admission:string;rows:Message[];cursor:string};
export type ChatWallet=ChatSender&Pick<typeof import("../wallet/client").wallet,"tradeChat"|"markChatRead">;
type ChatRead={
  wallet:ChatWallet;
  trade:Trade;
  admission:string;
  revision:number;
  canQueue?:boolean;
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
  function settle(key:string,message:Message,result:ChatResult){
    update(key,old=>{
      const pending=old.pending??[];
      if(!pending.includes(message))return old;
      if(result.status!=="refused")
        return {...old,pending:pending.map(row=>row===message?{...row,pending:result.status==="held"}:row)};
      return unsent({...old,pending:pending.filter(row=>row!==message)},message,result.message);
    },result.status!=="refused");
  }

  // The worker can finish a restored send before its first page reaches us.
  // Share one listener across the recovered commands and release it as soon
  // as each command has either a receipt or a verified transcript entry.
  function watchRestored(key:string,{wallet,trade:{id}}:ChatRead){
    const waiting=new Map<string,Message>();
    let early:Map<string,ChatResult>|undefined=new Map();
    function receive(result:ChatResult){
      if(result.trade!==id)return;
      if(early){early.set(result.id,result);return;}
      const message=waiting.get(result.id);
      if(!message)return;
      stopDelivery.get(message)?.();
      settle(key,message,result);
    }
    const stop=wallet.watchTradeChat(receive);
    return (messages:Message[]=[])=>{
      if(!early)return;
      const results=early;
      early=undefined;
      if(!messages.length){stop();return;}
      for(const message of messages){
        waiting.set(message.id,message);
        stopDelivery.set(message,()=>{
          if(waiting.delete(message.id)&&!waiting.size)stop();
        });
      }
      update(key,old=>({...old,pending:[...(old.pending??[]),...messages]}));
      for(const result of results.values())receive(result);
    };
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
    type Refresh={admissionOnly:boolean;reply?:Promise<WalletReply>;restore?:ReturnType<typeof watchRestored>;draft?:Draft};
    let running:Refresh|undefined;
    let again=false,attempt=0,timer:ReturnType<typeof setTimeout>|undefined;
    const reading=new Set<string>();
    let readRetry:ReturnType<typeof setTimeout>|undefined;
    let listener:(()=>void)|undefined;

    let transcript:Message[]|undefined,outgoing:Message[]|undefined,saving:Message|undefined,messages:Message[]=[];
    function view(){
      const draft=drafts.get(key)??empty;
      // Typing the next draft shouldn't rebuild or scroll the transcript.
      if(transcript!==rows||outgoing!==draft.pending||saving!==draft.saving){
        transcript=rows;outgoing=draft.pending;saving=draft.saving;
        const local=outgoing?.filter(item=>!rows.some(row=>row.id===item.id));
        messages=local?.length||saving?rows.concat(local??[],saving??[]):rows;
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
      clearTimeout(readRetry);
      readRetry=undefined;
      reading.clear();
      current=last=undefined;
      running?.restore?.();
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

    function markRead(ids:string[]){
      const view=current;
      if(!view||frozen||!view.connected||admission!==view.admission)return;
      const visible=new Set(ids);
      const batch=rows.filter(m=>m.actor!==actor&&!m.pending&&!m.seen&&visible.has(m.id)&&!reading.has(m.id))
        .slice(0,100).map(m=>m.id);
      if(!batch.length)return;
      for(const id of batch)reading.add(id);
      void view.wallet.markChatRead(view.trade,batch).then(()=>{
        for(const id of batch)reading.delete(id);
        if(!current)return;
        const confirmed=new Set(batch);
        rows=rows.map(m=>confirmed.has(m.id)?{...m,seen:true}:m);
        publish();
      },()=>{
        // Lost acknowledgements are safe to repeat. Let the observer check
        // visibility again before sharing anything on a second attempt.
        for(const id of batch)reading.delete(id);
        if(!current||readRetry)return;
        readRetry=setTimeout(()=>{
          readRetry=undefined;
          if(current?.connected){rows=rows.slice();publish();}
        },5000);
      });
    }

    function accept(read:ChatRead,request:Refresh,page:Message[],receipts?:WalletReply["chatReads"]){
      const live=!frozen && !!last;
      // Local saves belong only to the draft. Caching them in the transcript
      // would leave a second Pending bubble after a terminal refusal.
      const received=page.some(row=>row.localOnly)?page.filter(row=>!row.localOnly):page;
      if(page!==received&&!request.draft?.saving){
        const draft=drafts.get(key);
        const restored=page.filter(row=>row.localOnly&&row.actor===actor&&
          !request.draft?.pending?.some(m=>m.id===row.id)&&!draft?.pending?.some(m=>m.id===row.id));
        if(restored.length&&!draft?.saving)(request.restore??watchRestored(key,read))(restored);
      }
      // Pending rows are a snapshot of the sender's private outbox. They
      // never advance the public cursor or suppress the eventual release.
      const seen=new Set(rows.filter(row=>!row.pending).map(row=>row.id));
      if(frozen||!loaded)rows=received;
      else if(received.length||rows.some(m=>m.pending))
        rows=[...rows.filter(m=>!m.pending),...received.filter(row=>!seen.has(row.id))];
      if(receipts){
        const opened=new Set(receipts.read),viewed=new Set(receipts.seen);
        rows=rows.map(m=>m.pending?m:m.actor===actor?
          opened.has(m.id)&&!m.read?{...m,read:true}:m:
          viewed.has(m.id)&&!m.seen?{...m,seen:true}:m);
      }
      loaded=true;
      cursor=rows.findLast(row=>!row.pending)?.id;
      last=read;
      // A transcript may arrive before the delivery callback.
      // A server-held row supersedes its draft too. Removing it from the
      // private snapshot (expiry or cancellation) must also remove the bubble.
      const confirmed=new Set(received.map(row=>row.id));
      // An acknowledged hold has no remaining delivery listener. Its first
      // snapshot may already omit it if the room was closed during expiry.
      // A read started before the acknowledgement cannot settle that hold.
      for(const message of request.draft?.pending??[])
        if(message.pending&&!stopDelivery.has(message))confirmed.add(message.id);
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
      const request:Refresh={admissionOnly,draft:drafts.get(key)};
      running=request;
      again=false;
      try{
        if(!frozen&&!loaded&&!request.draft?.saving&&!request.draft?.pending?.length)request.restore=watchRestored(key,read);
        request.reply=read.wallet.tradeChat(read.trade,frozen?undefined:cursor,admissionOnly);
        const reply=await request.reply;
        if(running!==request)return;
        attempt=0;
        admission=read.admission;
        escrowCheck=reply.escrowCheck?{trade:read.trade,...reply.escrowCheck}:undefined;
        error="";
        if(!admissionOnly)accept(read,request,reply.messages??[],reply.chatReads);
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
        request.restore?.();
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
      if(before?.admission===read.admission && before.revision===read.revision && before.connected===read.connected){
        // Expiring a private message sends no trade hint. Reconcile once
        // when the room clock closes the queue, including an in-flight read.
        if(before.canQueue&&!read.canQueue&&(running||rows.some(m=>m.pending)))return void refresh();
        return refreshEscrow(before.trade);
      }
      // The initial worker read already waits for connection. A real hint
      // during that wait still needs a second incremental read.
      if(running && !loaded && before?.connecting && !before.connected && read.connected &&
        before.admission===read.admission && before.revision===read.revision)return;
      // Do not turn an interrupted transcript read into an admission-only
      // check when the escrow changes before the message hint is covered.
      const needsHistory=!!error || again || running?.admissionOnly===false;
      if(before?.admission!==read.admission){
        running?.restore?.();
        running=undefined;
        attempt=0;
      }
      const admissionOnly=!needsHistory && !frozen && loaded && last?.revision===read.revision && last.connected===read.connected &&
        !(last.trade.state==="matched"&&read.trade.state!=="matched");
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
        else{
          stopDelivery.set(message,delivery.stop);
          delivery.onResult(result=>settle(key,message,result));
        }
      }catch{
        update(key,old=>unsent({...old,saving:undefined},{...local,text:value},"Message couldn't be saved. Edit it or try sending again."));
        return current?.admission===read.admission?"failed":undefined;
      }
    }

    return {
      subscribe,snapshot:()=>snapshot,observe,send,markRead,
      edit:(text:string)=>update(key,old=>({...old,text})),
      restore:(id:string)=>update(key,old=>{
        const message=old.refused?.find(row=>row.id===id);
        return old.text||!message?old:{...old,text:message.text,refused:old.refused?.filter(row=>row!==message)};
      }),
    };
  }
  return {open};
}
