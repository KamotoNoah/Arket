import type {Trade} from "../protocol";
import {jointPaymentReady} from "../trade/lifecycle";
import {details,type TradeDetails} from "../trade/model";
import {chatDeadline,selectedPayment} from "../trade/payment-timing";
import type {WalletKeys} from "./keys";
import {encryptedSetting} from "./storage";
import {WalletRefusal,type TradeActionRequest} from "./types";

type Choice=NonNullable<TradeActionRequest["paymentInstructions"]>;
type Template={method:string;currency:string;text:string};
type Note=Template&{id:string;generation:string;approval:string;expires:number};
type Saved={pending:Note[];templates:Template[]};

export function checkInstructions(choice:Choice){
  if(typeof choice.text!=="string"||!choice.text.trim()||choice.text.length>1000||typeof choice.remember!=="boolean")
    throw new WalletRefusal("Enter payment instructions of up to 1,000 characters.");
}

// This permission belongs to one signed contribution, even if the offer is
// taken again. A remembered template alone never confers permission to send.
export function instructionsReady(note:Note,trade:Trade,d:TradeDetails){
  const approval=trade.maker_role==="seller"?d.pairingConsent:d.takerConsent;
  return trade.state==="funded"&&trade.id===note.id&&d.generation===note.generation&&
    approval?.command.command_id===note.approval&&d.paymentMethod===note.method&&trade.fiat_currency===note.currency&&
    !!d.timingProof&&!!(d.payout||d.readinessProof||d.readinessRenewal&&jointPaymentReady(d))&&!d.paymentReport&&!d.cancellation&&!d.dispute&&!d.outcome&&
    Date.now()<Math.min(note.expires,d.deadline??0,chatDeadline(d)??0)*1000;
}

export function paymentInstructions(keys:WalletKeys,current:()=>void){
  let pending=new Map<string,Note>();
  async function read(merge?:(saved:Saved)=>Saved){
    return encryptedSetting<Saved>(keys,"settings:payment-instructions",{pending:[],templates:[]},value=>{
      const saved=value as Saved;
      if(!Array.isArray(saved.pending)||!Array.isArray(saved.templates))throw new Error();
      return saved;
    },merge?{merge}:undefined,current);
  }
  async function update(merge?:(saved:Saved)=>Saved){
    const saved=await read(merge);
    current();
    pending=new Map(saved.pending.map(note=>[note.id,note]));
  }
  return {
    async open(){
      await update();
      if([...pending.values()].some(note=>note.expires*1000<=Date.now()))
        await update(saved=>({...saved,pending:saved.pending.filter(note=>note.expires*1000>Date.now())}));
    },
    get:(id:string)=>pending.get(id),
    async template(method:string,currency:string){
      return (await read()).templates.find(t=>t.method===method&&t.currency===currency)?.text??"";
    },
    async stage(trade:Trade,approval:string,choice:Choice){
      const d=details(trade);
      const template={method:d.paymentMethod,currency:trade.fiat_currency,text:choice.text.trim()};
      // A losing take may never be observed again. Bound local retention by
      // the funding window and the selected payment window.
      const expires=Math.floor(Date.now()/1000)+d.directFunding.fundingWindow+selectedPayment(d).seconds+d.reserve;
      const note={...template,id:trade.id,generation:d.generation,approval,expires};
      await update(saved=>{
        const templates=saved.templates.filter(t=>t.method!==template.method||t.currency!==template.currency);
        if(choice.remember)templates.push(template);
        return {templates,pending:[...saved.pending.filter(n=>n.id!==note.id),note]};
      });
    },
    clear:(note:Note)=>update(saved=>({...saved,pending:saved.pending.filter(n=>n.approval!==note.approval)})),
  };
}
