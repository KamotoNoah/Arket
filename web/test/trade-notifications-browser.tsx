import {createRoot} from "react-dom/client";
import {labFixture,type SceneID} from "../src/dev/trade-scenes";
import {NETWORK,type Change} from "../src/protocol";
import {TradeUpdates} from "../src/trade/TradeUpdates";
import {InstalledSettings} from "../src/ui/InstalledSettings";
import type {TradeUpdate} from "../src/trade/update-view";
import {useMarket} from "../src/trade/useMarket";
import {tradePeople} from "../src/trade/view";
import {personaIcon} from "../src/ui/Persona";
import {nativeTor,wallet} from "../src/wallet/client";

// Isolated browser page. Drive the real market observer and inbox through the
// wallet boundary, without a signer, provider, or network session.
export type NoticeScene="offer"|"funded"|"buyer-taker"|"seller-taker";
export function mountNotifications(start:NoticeScene){
  const offer=start==="offer";
  const maker=start==="seller-taker"?"buyer":"seller";
  const viewer=start==="buyer-taker"?"buyer":"seller";
  const fixture=(scene:SceneID)=>labFixture({scene,maker,viewer});
  const {actor,trade:initial}=fixture(offer?"listed":start==="funded"?"funded":"buyer-funded");
  let trade={...initial,id:crypto.randomUUID(),event_seq:"9"};
  const opened:string[]=[];
  const event=(seq:number,action:string,source:TradeUpdate["source"]="peer"):TradeUpdate=>({
    seq:String(seq),action,source,trade_id:trade.id,viewer_role:viewer,
    state:trade.state,occurred_at:new Date().toISOString(),
  });
  const scenes:Partial<Record<string,SceneID>>={match:"matched",payout:"funded",paid:"payment_sent",dispute:"disputed",complete:"completed"};
  function advance(action:string,seq:number){
    if(["chat","case_reply","escrow_follow_up"].includes(action))return "chat_changed";
    trade={...trade,event_seq:String(seq)};
    const scene=action==="complete"&&trade.state==="matched"?"seller-funded":scenes[action];
    if(scene){
      const next=fixture(scene).trade;
      trade={...next,id:trade.id,revision:String(Number(trade.revision)+1),event_seq:trade.event_seq};
    }
    return "trade_changed";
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
  function Screen({unlocked,room=false}:{unlocked:boolean;room?:boolean}){
    market=useMarket(unlocked?actor:undefined,0,room,true);
    return unlocked?<><InstalledSettings/><TradeUpdates {...market.updates} onOpen={async(row,current)=>{
      const saved=await market.readSavedTrade(row);
      if(!current()||saved.id!==trade.id)throw Error("Cannot open this update.");
      opened.push(saved.id);
    }}/></>:null;
  }
  const root=createRoot(document.body.appendChild(document.createElement("div")));
  root.render(<Screen unlocked/>);
  return {
    network:NETWORK,nativeTor,opened,tradeID:trade.id,caseReply:()=>market.caseReply,
    ready:()=>market?.connected&&market.ownReady&&!market.checking&&market.updates.recent.length>0,
    openRoom:()=>root.render(<Screen unlocked room/>),
    latest:()=>market.updates.recent[0]?.seq,
    history:()=>market.updates.history(),
    async loadPortrait(){
      const {peer}=tradePeople(trade,actor);
      if(!peer)throw Error("This fixture needs a matched peer.");
      await personaIcon(peer.appearance??peer.actor);
    },
    fundingClock(seq:number){
      advance("match",seq);
      // Use the matched offer’s funding window. Its five-minute warning is one minute away.
      const d=JSON.parse(trade.details!),now=Math.floor(Date.now()/1000);
      d.fundingDeadline=now+360;
      d.matchedAt=d.fundingDeadline-d.directFunding.fundingWindow;
      d.matchProof={matchedAt:d.matchedAt};
      trade={...trade,details:JSON.stringify(d),revision:String(Number(trade.revision)+1)};
      change({kind:"trade_changed",trade_id:trade.id,revision:trade.revision,update:event(seq,"match")});
      flush();
      return now;
    },
    emit(seq:number,action:string,source?:TradeUpdate["source"]){
      const kind=advance(action,seq);
      change({kind,trade_id:trade.id,revision:trade.revision,update:event(seq,action,source)});
      flush();
    },
    reconnect(seq:number){advance("paid",seq);head=event(seq,"paid");market.reconnect();},
    lock:()=>root.render(<Screen unlocked={false}/>),
    unlock:()=>root.render(<Screen unlocked/>),
  };
}
