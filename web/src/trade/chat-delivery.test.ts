import assert from "node:assert/strict";
import test from "node:test";
import type {Trade} from "../protocol";
import type {ChatResult} from "../wallet/types";
import {sendChat,type ChatSender} from "./chat-delivery";

const trade={id:"one"} as Trade;

test("overlapping sends match an early refusal and a late delivery by trade and signed ID",async()=>{
  const listeners=new Set<(event:ChatResult)=>void>();
  const emit=(event:ChatResult)=>{for(const notify of listeners)notify(event);};
  const refused:ChatResult={trade:trade.id,id:"signed-B",status:"refused",message:"Chat closed"};
  const delivered:ChatResult={trade:trade.id,id:"signed-A",status:"delivered"};
  const wallet:ChatSender={
    watchTradeChat:notify=>{listeners.add(notify);return ()=>{listeners.delete(notify);};},
    sendTradeChat:async(_,text)=>{
      if(text==="B"){
        emit(refused);
        emit({...delivered,trade:"other"});
        emit({...refused,id:"unrelated"});
      }
      return {id:"signed-"+text};
    },
  };
  const [first,second]=await Promise.all([sendChat(wallet,trade,"A"),sendChat(wallet,trade,"B")]);
  const results:ChatResult[]=[];
  first.onResult(event=>results.push(event));
  second.onResult(event=>results.push(event));
  assert.equal(second.id,refused.id);
  assert.deepEqual(results,[refused]);
  assert.equal(listeners.size,1);
  emit({...delivered,trade:"other"});
  emit(refused);
  assert.deepEqual(results,[refused]);
  emit(delivered);
  assert.equal(first.id,delivered.id);
  assert.deepEqual(results,[refused,delivered]);
  assert.equal(listeners.size,0);
});

test("failed saves and explicit stops detach exactly once and ignore queued notifications",async()=>{
  let notify!:(result:ChatResult)=>void,stopped=0;
  const event:ChatResult={trade:trade.id,id:"signed",status:"delivered"};
  const wallet:ChatSender={
    watchTradeChat:listener=>{notify=listener;return ()=>{stopped++;};},
    sendTradeChat:async(_,text)=>{
      if(text==="fail"){notify(event);throw Error("Save failed");}
      return {id:event.id};
    },
  };
  await assert.rejects(sendChat(wallet,trade,"fail"),/Save failed/);
  assert.equal(stopped,1);
  const saved=await sendChat(wallet,trade,"ok");
  saved.onResult(()=>assert.fail("Stopped delivery"));
  saved.stop();
  notify(event);
  saved.stop();
  assert.equal(stopped,2);
});
