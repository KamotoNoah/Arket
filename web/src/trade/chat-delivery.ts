import type {Trade} from "../protocol";
import type {ChatResult} from "../wallet/types";

export type ChatSender=Pick<typeof import("../wallet/client").wallet,"watchTradeChat"|"sendTradeChat">;
type Listener=(result:ChatResult)=>void;

// The save assigns the signed ID. Trade Lab can announce delivery before
// that reply, while the worker may deliver much later. Stopping only ends
// this wait, never the worker's retries of a saved command.
export async function sendChat(wallet:ChatSender,trade:Trade,text:string){
  const tradeID=trade.id;
  const early=new Map<string,ChatResult>();
  let receive:Listener|undefined=event=>early.set(event.id,event);
  const unsubscribe=wallet.watchTradeChat(event=>{
    if(event.trade===tradeID)receive?.(event);
  });

  function stop(){
    if(!receive)return;
    receive=undefined;
    early.clear();
    unsubscribe();
  }
  try{
    const {id}=await wallet.sendTradeChat(trade,text);
    // Allow the caller to record its pending message before notifying it.
    function onResult(notify:Listener){
      if(!receive)return;
      receive=event=>{
        if(event.id!==id)return;
        stop();
        notify(event);
      };
      const event=early.get(id);
      early.clear();
      if(event)receive(event);
    }
    return {id,onResult,stop};
  }catch(error){
    stop();
    throw error;
  }
}
