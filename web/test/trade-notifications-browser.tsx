import {createRoot} from "react-dom/client";
import {labFixture} from "../src/dev/trade-scenes";
import {NETWORK,type Change} from "../src/protocol";
import {TradeUpdates} from "../src/trade/TradeUpdates";
import type {TradeUpdate} from "../src/trade/update-view";
import {useMarket} from "../src/trade/useMarket";
import {nativeTor,wallet} from "../src/wallet/client";

// Isolated browser page. Drive the real market observer and inbox through the
// wallet boundary, without a signer, provider, or network session.
export function mountNotifications(offer:boolean){
  const fixture=(scene:"listed"|"matched"|"funded"|"payment_sent"|"completed")=>labFixture({scene,maker:"seller",viewer:"seller"});
  const {actor,trade:initial}=fixture(offer?"listed":"funded");
  let trade={...initial,id:crypto.randomUUID()};
  const event=(seq:number,action:string,source:TradeUpdate["source"]="peer"):TradeUpdate=>({
    seq:String(seq),action,source,trade_id:trade.id,viewer_role:"seller",
    state:trade.state,occurred_at:new Date().toISOString(),
  });
  function advance(action:string){
    if(action==="match"||action==="paid"||action==="complete"){
      const next=fixture(action==="complete"?"completed":action==="paid"?"payment_sent":"matched").trade;
      if(next.state!==trade.state)trade={...next,id:trade.id,revision:String(Number(trade.revision)+1)};
    }
  }
  let head=event(9,offer?"publish":"chat",offer?"you":"peer"),market!:ReturnType<typeof useMarket>;
  let change!:(value:Change)=>void,flush!:()=>void;
  wallet.tradeIDs=async()=>({tradeIDs:[trade.id],pendingTradeIDs:[trade.id]});
  wallet.authorizeTrade=async()=>actor;
  wallet.tradeObserved=async()=>({});
  wallet.cacheTrades=async()=>{};
  wallet.tradeUpdateRead=async()=>({baseline:"10",trades:{}});
  wallet.watchMarket=(_after,onChange,onState)=>{
    change=onChange;flush=onState;flush();
    return ()=>{};
  };
  wallet.service=async(operation,payload)=>{
    let result:unknown;
    if(operation==="authenticate")result={actor};
    else if(operation==="snapshot")result={trades:(payload as {listed?:boolean}).listed?[]:[trade],cursor:head.seq==="9"?"10":head.seq};
    else if(operation==="changes")result={updates:(payload as {history?:boolean}).history?[event(8,"chat")]:[head]};
    else if(operation==="trade")result=trade;
    else throw Error("Unexpected notification fixture operation "+operation);
    return {protocol:"arket.service.v1",network:NETWORK,service:"",id:"",operation,digest:"",status:200,payload:JSON.stringify(result)};
  };
  function Screen({unlocked}:{unlocked:boolean}){
    market=useMarket(unlocked?actor:undefined,0,false,true);
    return unlocked?<TradeUpdates {...market.updates} onOpen={async()=>{}}/>:null;
  }
  const root=createRoot(document.body.appendChild(document.createElement("div")));
  root.render(<Screen unlocked/>);
  return {
    network:NETWORK,nativeTor,
    ready:()=>market?.connected&&market.ownReady&&!market.checking&&market.updates.recent.length>0,
    history:()=>market.updates.history(),
    emit(seq:number,action:string,source?:TradeUpdate["source"]){
      advance(action);
      const update=event(seq,action,source);
      change({kind:action==="chat"?"chat_changed":"trade_changed",trade_id:trade.id,revision:trade.revision,update});
      flush();
    },
    reconnect(seq:number){advance("paid");head=event(seq,"paid");market.reconnect();},
    lock:()=>root.render(<Screen unlocked={false}/>),
  };
}
