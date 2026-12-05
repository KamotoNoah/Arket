import type {PayRequest} from "@arkade-os/lnurl-client";
import {lightningRange,payer,recipientInvoice} from "./lnurl-payer";
let request:PayRequest|undefined;
self.onmessage=async({data}:{data:{target:string}|{amount:number}})=>{
  try{
    if("target" in data){
      request=await payer.resolve(data.target);
      const {min,max}=lightningRange(request);
      self.postMessage({min,max});
    }else if(request)self.postMessage({invoice:await recipientInvoice(request,data.amount)});
  }catch{
    self.postMessage({error:"target" in data?"Could not load this recipient’s Lightning payment limits.":"The recipient could not supply a matching Lightning invoice."});
  }
};
